// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@/generated/prisma/client';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? url;
const run = randomUUID().slice(0, 8);
const first = `p5${run}a`;
const second = `p5${run}b`;
const tables = ['pharmacy_medicines', 'pharmacy_presentations', 'pharmacy_pack_levels'] as const;
type Tx = Prisma.TransactionClient;
const real = `p5${run}c`;
const actor = `p5${run}u`;

// Mock only the web identity boundary; the snapshot operation, signatures and forced row
// security run for real against PostgreSQL (as src/server/routers/pharmacy-offline.db.test.ts).
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: vi.fn(async () => ({
    organization: { id: `p5${run}c` },
    session: { user: { id: `p5${run}u`, role: 'ADMIN' } },
  })),
}));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: vi.fn(async () => ({})),
  hasModule: vi.fn(() => true),
}));
vi.mock('@/lib/abac', () => ({
  can: vi.fn(async () => true),
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: () => ({ ok: true }),
  clientIp: () => '127.0.0.1',
}));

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

async function seed(tx: Tx, org: string, count: number, rxRow = 2) {
  await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${org}, true)`;
  await tx.$executeRaw`INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","updatedAt")
    VALUES (${org},${org},${org},${org},'ACTIVE','SHARED',now())`;
  await tx.$executeRaw`INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
    VALUES (${org},${org},'P5','P5 branch','Fixture street','Fixture city','PB',now())`;
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily",saleable,rx,"updatedAt")
    SELECT ${org} || lpad(n::text,5,'0'), ${org}, 'Fixture ' || n, 'PHARMACEUTICAL', true, n=${rxRow}, now()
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
              const rows = await catalogue(tx, org);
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

// The real offline snapshot operation, on a branch with 26,000 medicines, lots and price rules.
// Committed fixture rows use unique run ids in the disposable database.
describe.skipIf(!url)('P5 offline counter snapshot operation at tenant scale', () => {
  const lotCount = 200;
  const medicines = 26000;
  const ownerDb = new PrismaClient({ adapter: new PrismaPg({ connectionString: ownerUrl }) });
  const times: number[] = [];
  let catalog: { id: string; presentations: { packLevels: unknown[] }[] }[] = [];
  let prices: unknown[] = [];
  let snapshotKinds: string[] = [];
  let complete: unknown;
  let counterCall: (operation: 'snapshot', token: string) => Promise<Response>;
  let counterToken = '';

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl!);
    await ownerDb.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL row_security = on');
        await tx.$queryRaw`SELECT set_config('app.is_platform_admin','false',true)`;
        // No prescription-only row: every one of the 26,000 medicines is eligible.
        await seed(tx, real, medicines, 0);
        await tx.$executeRaw`INSERT INTO pharmacy_manufacturing_batches (id,"organizationId","medicineId","batchNumber","expiresAt","expiryPrecision","updatedAt")
          SELECT 'b' || id,${real},id,'BATCH-' || id,TIMESTAMP '2030-01-01','DAY',now() FROM pharmacy_medicines
          WHERE "organizationId"=${real} ORDER BY id LIMIT ${lotCount}`;
        await tx.$executeRaw`INSERT INTO pharmacy_inventory_lots (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedExpiresAt","receivedExpiryPrecision","receivedAt","updatedAt")
          SELECT 'l' || m.id,${real},${real},'b' || m.id,'kp' || m.id,10,'P5 supplier','P5-INV',50,1000,TIMESTAMP '2030-01-01','DAY',now(),now()
          FROM pharmacy_medicines m WHERE m."organizationId"=${real} ORDER BY m.id LIMIT ${lotCount}`;
        await tx.$executeRaw`INSERT INTO pharmacy_medicine_pack_mrps (id,"organizationId","packLevelId","batchReference","printedMrpMinor","roundingIncrementMinor")
          SELECT 'r' || m.id,${real},'kp' || m.id,'BATCH-' || m.id,1000,5
          FROM pharmacy_medicines m WHERE m."organizationId"=${real} ORDER BY m.id LIMIT ${lotCount}`;
      },
      { timeout: 120000 }
    );
  }, 130000);
  afterAll(async () => {
    await ownerDb.$disconnect();
  });

  it('builds the snapshot through the real operation within the generous five-run median budget', async () => {
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { enrollPharmacyCounter } = await import('@/lib/pharmacy/offline-devices');
    const { pharmacyCounterRoute } = await import('@/server/routers/pharmacy-offline');
    const { secret } = await withTenantDb(real, async (db) => {
      await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
      await db.user.create({
        data: {
          id: actor,
          name: 'P5 operator',
          email: `${actor}@example.test`,
          department: 'PHARMACY',
          title: 'Manager',
          role: 'ADMIN',
        },
      });
      await db.userPermissionOverride.create({
        data: {
          userId: actor,
          capability: 'pharmacy:counter',
          effect: 'ALLOW',
          reason: 'P5 fixture operator',
        },
      });
      // Counter staff are assigned to the branch they sell at; a role ADMIN does not cross branches.
      await db.pharmacyBranchAssignment.create({
        data: { branchId: real, userId: actor },
      });
      return enrollPharmacyCounter(
        db,
        { organizationId: real, branchId: real, actorId: actor },
        { name: 'P5 counter' }
      );
    });
    function call(operation: Parameters<typeof pharmacyCounterRoute>[0], token = '') {
      return pharmacyCounterRoute(operation)(
        new Request(`https://tenant.test/api/pharmacy/counter/${operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'x-terminal-session': token },
          body: '{}',
        })
      );
    }
    counterCall = call;
    const established = await call('establish');
    expect(established.status).toBe(201);
    const token = (await established.json()).sessionToken as string;
    counterToken = token;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const response = await call('snapshot', token);
      const body = await response.json();
      times.push(performance.now() - start);
      expect(response.status).toBe(200);
      const found = body.snapshots as { envelope: { kind: string }; payload: unknown }[];
      complete = body.catalogComplete;
      snapshotKinds = found.map((s) => s.envelope.kind);
      catalog = found.find((s) => s.envelope.kind === 'CATALOG')!.payload as typeof catalog;
      prices = found.find((s) => s.envelope.kind === 'PRICES')!.payload as unknown[];
    }
    const median = [...times].sort((a, b) => a - b)[2];
    // Report-only in effect: the full 26,000-medicine snapshot is a large signed payload, so the
    // budget is generous and only guards against a runaway, not a tight timing.
    console.info(`P5 snapshot operation median ${median.toFixed(3)} ms`);
    expect(median).toBeLessThan(4000);
  }, 120000);

  it('signs every snapshot kind with the seeded lots and price rules', () => {
    expect(snapshotKinds).toEqual(['CATALOG', 'PRICES', 'TAX', 'RULES', 'LOT_BALANCES']);
    expect(prices).toHaveLength(lotCount);
    expect(prices).toContainEqual(expect.objectContaining({ roundingIncrementMinor: 5 }));
  });

  it('the snapshot catalogue carries every medicine', () => {
    expect(catalog).toHaveLength(medicines);
    expect(complete).toBe(true);
  });

  it('reports catalogComplete=false and stops at the ceiling past 50,000 medicines', async () => {
    const ceiling = 50000;
    await ownerDb.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL row_security = on');
        await tx.$queryRaw`SELECT set_config('app.is_platform_admin','false',true)`;
        await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${real}, true)`;
        // 26,000 seeded + 24,001 more = 50,001, one past the ceiling.
        await tx.$executeRaw`INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily",saleable,rx,"updatedAt")
          SELECT ${real} || lpad(n::text,5,'0'), ${real}, 'Fixture ' || n, 'PHARMACEUTICAL', true, false, now()
          FROM generate_series(${medicines + 1}::int, ${ceiling + 1}::int) n`;
      },
      { timeout: 120000 }
    );
    const response = await counterCall('snapshot', counterToken);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.catalogComplete).toBe(false);
    expect(body.catalogLimit).toBe(ceiling);
    const found = body.snapshots as { envelope: { kind: string }; payload: unknown }[];
    const cut = found.find((s) => s.envelope.kind === 'CATALOG')!.payload as unknown[];
    expect(cut).toHaveLength(ceiling);
    const rules = found.find((s) => s.envelope.kind === 'RULES')!.payload as {
      catalogComplete: boolean;
    };
    expect(rules.catalogComplete).toBe(false);
  }, 180000);
});
