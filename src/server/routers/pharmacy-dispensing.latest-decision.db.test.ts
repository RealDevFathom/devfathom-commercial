// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaPg } from '@prisma/adapter-pg';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient, type PharmacyReviewDecisionKind } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { readCounterCart } from '@/lib/pharmacy/counter';
import { completePaidPharmacySale } from '@/lib/pharmacy/sale-completion';
import { applyPharmacyTender } from '@/lib/pharmacy/settlement';
import { assertPharmacistApproved } from '@/lib/pharmacy/dispensing';
import { selfSignRxReview } from '@/lib/pharmacy/rx-review-self-sign';
import { pharmacyDispensingRouter } from './pharmacy-dispensing';
import { router, type TRPCContext } from '../trpc';

// Only the review, its audit evidence and the report need storage. Other sale
// prerequisites are fixed synthetic inputs. No configured database or payment adapter.
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/abac', async (original) => ({
  ...(await original<typeof import('@/lib/abac')>()),
  can: vi.fn(async () => true),
}));
vi.mock('@/lib/pharmacy/regulatory', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/regulatory')>()),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));

const scope = { organizationId: 'synthetic-org', branchId: 'synthetic-branch', actorId: 'p1' };
const mounted = router({ pharmacyDispensing: pharmacyDispensingRouter });
const migrations = (name: string) =>
  readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8');
const report = readFileSync('scripts/reports/pharmacy-refused-at-completion.sql', 'utf8');
const socketDirectory = mkdtempSync(join(tmpdir(), 'rx-review-'));
const pg = new PGlite();
const server = new PGLiteSocketServer({ db: pg, path: join(socketDirectory, '.s.PGSQL.5432') });
const prisma = new PrismaClient({
  adapter: new PrismaPg({
    host: socketDirectory,
    port: 5432,
    user: 'postgres',
    database: 'postgres',
    max: 1,
  }),
});

beforeAll(async () => {
  // FK parents for the original review migration. Load its actual constraints,
  // self-approval trigger and append-only triggers, then apply the new migration twice.
  for (const table of [
    'pharmacy_prescription_lines',
    'pharmacy_prescriptions',
    'pharmacy_patients',
    'pharmacy_prescribers',
    'pharmacy_inventory_lots',
    'pharmacy_stock_movements',
  ])
    await pg.exec(
      `CREATE TABLE ${table} (id text, "organizationId" text, UNIQUE ("organizationId",id))`
    );
  await pg.exec(`CREATE TABLE pharmacy_sales (id text, "organizationId" text, "branchId" text, "completedAt" timestamp(3));
    CREATE TABLE pharmacy_sale_lines (id text, "organizationId" text, "saleId" text);
    CREATE TABLE synthetic_audit (entry jsonb);
    SET app.current_organization_id = 'synthetic-org';
    INSERT INTO pharmacy_prescription_lines VALUES ('rx', 'synthetic-org')`);
  await pg.exec(migrations('20260902170000_pharmacy_rx_review_substitution_controlled_register'));
  await pg.exec(migrations('20261118124600_pharmacy_rx_review_solo_self_sign'));
  // Existing decisions can share their millisecond timestamp. The historical
  // fixture has no completion and no reliable ordering between the two actors.
  await pg.exec(`INSERT INTO pharmacy_pharmacist_review_items
      (id, "prescriptionLineId", "saleLineId", "requestedByUserId")
      VALUES ('legacy-tie', 'rx', 'legacy-tie', 'requester');
    INSERT INTO pharmacy_pharmacist_review_decisions
      (id, "reviewItemId", kind, "actorUserId", "signedAt", "createdAt") VALUES
      ('z-sign', 'legacy-tie', 'SIGN', 'p1', '2020-01-02', '2020-01-02'),
      ('a-refuse', 'legacy-tie', 'REFUSE', 'p2', NULL, '2020-01-02')`);
  const guard = migrations('20261202040000_pharmacy_review_latest_decision');
  await pg.exec(guard);
  await pg.exec(guard);
  await server.start();
}, 30000);

afterAll(async () => {
  await prisma.$disconnect();
  await server.stop();
  await pg.close();
  rmSync(socketDirectory, { recursive: true, force: true });
});

async function fixture(id: string) {
  await pg.query('INSERT INTO pharmacy_sales VALUES ($1,$2,$3,NULL)', [
    id,
    scope.organizationId,
    scope.branchId,
  ]);
  await pg.query('INSERT INTO pharmacy_sale_lines VALUES ($1,$2,$1)', [id, scope.organizationId]);
  await prisma.pharmacyPharmacistReviewItem.create({
    data: {
      id,
      organizationId: scope.organizationId,
      requestedByUserId: 'requester',
      prescriptionLineId: 'rx',
      saleLineId: id,
    },
  });
  const line = {
    id,
    prescriptionLineId: 'rx',
    presentation: { presentation: 'tablet' },
    allocations: [],
    medicine: { rx: true, controlled: false, restricted: false, strengths: [] },
    quantity: 1,
    grossMinor: 100,
    discountMinor: 0,
  };
  const sale = { id, status: 'OPEN', lines: [line], tenders: [] };
  const tender = {
    saleId: id,
    deviceId: 'fixture',
    businessDate: new Date('2026-12-01'),
    type: 'CASH' as const,
    amountMinor: 100,
    idempotencyKey: id,
  };
  const actor = (userId: string) => ({
    id: userId,
    role: 'ADMIN',
    permissionOverrides: [],
    status: 'ACTIVE',
    organizationId: scope.organizationId,
  });
  const dbFor = (client: Prisma.TransactionClient) => ({
    pharmacyPharmacistReviewItem: client.pharmacyPharmacistReviewItem,
    pharmacyPharmacistReviewDecision: client.pharmacyPharmacistReviewDecision,
    // The production adapter executes advisory locks without decoding PostgreSQL void.
    $queryRaw: async (query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
      if ('sql' in query && query.sql.includes('pg_advisory_xact_lock')) {
        await client.$executeRaw(query);
        return [];
      }
      return client.$queryRaw(query, ...values);
    },
    $executeRaw: vi.fn(async () => 1),
    user: {
      findFirst: vi.fn(async ({ where }) => actor(where.id)),
      findUnique: vi.fn(async () => null),
    },
    pharmacyBranchAssignment: { findMany: vi.fn(async () => [{ branchId: scope.branchId }]) },
    pharmacyBranch: { findMany: vi.fn(async () => [{ id: scope.branchId }]) },
    pharmacySaleLine: {
      findFirst: vi.fn(async () => ({ ...line, branchId: scope.branchId, saleId: id })),
    },
    pharmacySale: { findFirst: vi.fn(async () => sale) },
    pharmacyDailyClose: { findFirst: vi.fn(async () => null) },
    pharmacyMoneyIdempotencyKey: {
      findUnique: vi.fn(async () => ({
        commandType: 'tender',
        payloadHash: createHash('sha256').update(JSON.stringify(tender)).digest('hex'),
      })),
    },
    pharmacyOwnerPolicy: {
      findUnique: vi.fn(async () => ({
        pharmacistCheckEnabled: false,
        pharmacistCheckPolicyVersion: 1,
      })),
    },
    auditLog: {
      create: vi.fn(
        async ({ data }) =>
          client.$executeRaw`INSERT INTO synthetic_audit VALUES (${JSON.stringify(data)}::jsonb)`
      ),
    },
  });
  const decide = (userId: string, kind: PharmacyReviewDecisionKind, reason?: string) =>
    prisma.$transaction(async (tx) => {
      const db = dbFor(tx);
      const caller = mounted.createCaller({
        session: { user: actor(userId) },
        db,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {}, db },
        entitlements: {
          organizationId: scope.organizationId,
          vertical: 'PHARMACY',
          enabledModules: ['pharmacy-core', 'pharmacy-dispensing'],
        },
      } as unknown as TRPCContext).pharmacyDispensing;
      return caller.decideReview({ reviewItemId: id, kind, reason });
    });
  return { db: dbFor(prisma) as unknown as ScopedDb, decide, sale, tender };
}

it('latest refusal blocks tender and completion, clears the counter flag and survives a clinical note', async () => {
  const id = 'synthetic-payment';
  const { db, decide, sale, tender } = await fixture(id);
  await decide('p1', 'SIGN');
  expect((await readCounterCart(db, scope, id)).lines[0]?.prescriptionSigned).toBe(true);
  await decide('p2', 'REFUSE');
  await decide('p1', 'COUNSEL');
  const denied = { code: 'PHARMACIST_APPROVAL_REQUIRED' };
  await expect(applyPharmacyTender(db, scope, tender)).rejects.toMatchObject(denied);
  await expect(completePaidPharmacySale(db, scope, sale as never, tender)).rejects.toMatchObject(
    denied
  );
  expect((await readCounterCart(db, scope, id)).lines[0]?.prescriptionSigned).toBe(false);
  sale.lines[0]!.medicine.controlled = true;
  await expect(applyPharmacyTender(db, scope, tender)).rejects.toMatchObject(denied);
  await expect(completePaidPharmacySale(db, scope, sale as never, tender)).rejects.toMatchObject(
    denied
  );
});

it('refuses a requester self-sign under lock and enforces the refusal in the database', async () => {
  const id = 'synthetic-self-sign';
  const { db, decide } = await fixture(id);
  await decide('p2', 'REFUSE');
  await expect(
    selfSignRxReview(db, {
      organizationId: scope.organizationId,
      actor: { id: 'requester' },
      reviewItemId: id,
    })
  ).rejects.toMatchObject({ reason: 'REFUSED' });
  await expect(decide('p1', 'SIGN')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    pg.query(
      `INSERT INTO pharmacy_pharmacist_review_decisions
      (id,"organizationId","reviewItemId",kind,"actorUserId","signedAt")
      VALUES ($1,$2,$3,'SIGN',$4,now())`,
      ['synthetic-decision', scope.organizationId, id, 'p1']
    )
  ).rejects.toThrow(/independent override/);
  expect(await prisma.pharmacyPharmacistReviewDecision.count({ where: { reviewItemId: id } })).toBe(
    1
  );
});

it('releases only a reasoned independent override and audits the decision', async () => {
  const id = 'synthetic-override';
  const { db, decide } = await fixture(id);
  const reason = 'Synthetic independent review completed.';
  const refusal = await decide('p2', 'REFUSE');
  for (const user of ['p2', 'requester'])
    await expect(decide(user, 'OVERRIDE', reason)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(decide('p1', 'OVERRIDE')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const override = await decide('p1', 'OVERRIDE', reason);
  expect(override).toMatchObject({
    kind: 'OVERRIDE',
    reason,
    actorUserId: 'p1',
    overrideSignedAt: expect.any(Date),
  });
  await expect(assertPharmacistApproved(db, id)).resolves.toBeUndefined();
  expect((await readCounterCart(db, scope, id)).lines[0]?.prescriptionSigned).toBe(true);
  const audit = await pg.query<{ entry: object }>(
    "SELECT entry FROM synthetic_audit WHERE entry->'metadata'->>'overturnedRefusalId'=$1",
    [refusal.id]
  );
  expect(audit.rows).toMatchObject([
    {
      entry: {
        actorId: 'p1',
        outcome: 'SUCCESS',
        action: 'pharmacyDispensing.decideReview',
        input: { kind: 'OVERRIDE', reason },
        metadata: { branchId: scope.branchId },
      },
    },
  ]);
});

it('holds a historical review when the timestamp cannot distinguish signature from refusal', async () => {
  await expect(assertPharmacistApproved(prisma, 'legacy-tie')).rejects.toMatchObject({
    code: 'PHARMACIST_APPROVAL_REQUIRED',
    refused: true,
  });
  const gate = await pg.query(`SELECT kind FROM pharmacy_rx_latest_gate($1,$2)`, [
    scope.organizationId,
    'legacy-tie',
  ]);
  expect(gate.rows).toEqual([{ kind: 'REFUSE' }]);
});

it('counts only refusals in force at completion in the read-only report', async () => {
  const sql = async () => (await pg.exec(report))[1]!.rows;
  expect(await sql()).toEqual([{ affected_sales: 0, refused_lines: 0 }]);
  const id = 'synthetic-history';
  const { decide } = await fixture(id);
  const refusal = await decide('p2', 'REFUSE');
  await pg.query('UPDATE pharmacy_sales SET "completedAt"=$1 WHERE id=$2', [refusal.createdAt, id]);
  await decide('p1', 'OVERRIDE', 'Synthetic follow-up.');
  const after = await fixture('synthetic-later-refusal');
  await pg.query('UPDATE pharmacy_sales SET "completedAt"=timestamp \'2020-01-01\' WHERE id=$1', [
    after.sale.id,
  ]);
  await after.decide('p2', 'REFUSE');
  expect(await sql()).toEqual([{ affected_sales: 1, refused_lines: 1 }]);
});
