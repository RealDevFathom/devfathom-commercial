/** X11b: filing a safety report is safe to retry. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '../trpc';

vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const suite = databaseUrl ? describe : describe.skip;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let router: typeof import('./pharmacy-reports').pharmacyReportsRouter;
let seedDepartments: typeof import('@/lib/test-support/departments').seedDepartments;
let testRole: string | null = null;

const org = `x11b_pv_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const owner = `${org}_owner`;
const second = `${org}_second`;
const branch = `${org}_branch`;
const occurredAt = new Date('2026-11-01T10:00:00Z');
const filing = (extra = {}) => ({
  branchId: branch,
  kind: 'ADVERSE_DRUG_REACTION' as const,
  occurredAt,
  assertedDescription: 'Patient reported a rash.',
  ...extra,
});

beforeAll(async () => {
  ({ withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db'));
  ({ pharmacyReportsRouter: router } = await import('./pharmacy-reports'));
  ({ seedDepartments } = await import('@/lib/test-support/departments'));
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const [role] = (
      await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user')
    ).rows;
    if (role.rolsuper || role.rolbypassrls) {
      testRole = `pv_qa_${randomUUID().replaceAll('-', '')}`;
      await client.query(`CREATE ROLE "${testRole}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await client.query(`GRANT USAGE ON SCHEMA public TO "${testRole}"`);
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${testRole}"`
      );
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${testRole}"`);
    }
  } finally {
    await client.end();
  }
  await withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: org,
        slug: org,
        legalName: org,
        displayName: org,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    })
  );
  await withTenantDb(org, async (db) => {
    await seedDepartments(db, [org], ['LEADERSHIP']);
    const role = await db.organizationRole.create({
      data: {
        key: 'owner-operator',
        name: 'Owner / Operator',
        permissions: { create: [{ capability: 'pharmacy:safety', effect: 'ALLOW' }] },
      },
    });
    for (const id of [owner, second])
      await db.user.create({
        data: {
          id,
          name: id,
          email: `${id}@example.test`,
          role: 'ADMIN',
          department: 'LEADERSHIP',
          title: 'Owner',
          organizationRoleId: role.id,
        },
      });
    await db.pharmacyBranch.create({
      data: {
        id: branch,
        code: 'MAIN',
        name: 'Main',
        addressLine: 'Test',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    for (const userId of [owner, second])
      await db.pharmacyBranchAssignment.create({ data: { branchId: branch, userId } });
  });
}, 60_000);

afterAll(async () => {
  if (!testRole) return;
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`DROP OWNED BY "${testRole}"`);
    await client.query(`DROP ROLE "${testRole}"`);
  } finally {
    await client.end();
  }
});

/** One filing in its own committed transaction, as one request. */
function file(input: ReturnType<typeof filing> & { clientRequestKey?: string }, userId = owner) {
  return withTenantDb(
    org,
    async (db: ScopedDb) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branch}, true)`;
      if (testRole) await db.$executeRawUnsafe(`SET LOCAL ROLE "${testRole}"`);
      const ctx = {
        db,
        entitlements: {
          organizationId: org,
          enabledModules: ['pharmacy-reports'],
          modules: [],
          limits: {},
          activeSeats: 1,
          seatLimit: 10,
        },
        session: {
          expires: 'later',
          user: { id: userId, role: 'ADMIN', status: 'ACTIVE', organizationId: org },
        },
        organization: { id: org, vertical: 'PHARMACY' },
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      } as unknown as TRPCContext;
      return router.createCaller(ctx).createPharmacovigilanceReport(input);
    },
    { timeout: 30_000, skipDrain: true }
  );
}
const count = () =>
  withTenantDb(org, async (db) => {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branch}, true)`;
    if (testRole) await db.$executeRawUnsafe(`SET LOCAL ROLE "${testRole}"`);
    return db.pharmacyPharmacovigilanceReport.count({ where: { organizationId: org } });
  });

suite('X11b safety report request key', () => {
  it('files one report for two concurrent identical requests', async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([
      file(filing({ clientRequestKey: key })),
      file(filing({ clientRequestKey: key })),
    ]);
    expect(a.id).toBe(b.id);
    expect(await count()).toBe(1);
  });

  it('returns the first report on a later retry', async () => {
    const key = randomUUID();
    const first = await file(filing({ clientRequestKey: key }));
    expect((await file(filing({ clientRequestKey: key }))).id).toBe(first.id);
    expect(await count()).toBe(2);
  });

  it('refuses the same key with a different payload', async () => {
    const key = randomUUID();
    await file(filing({ clientRequestKey: key }));
    await expect(
      file(filing({ clientRequestKey: key, assertedDescription: 'A different account.' }))
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'IDEMPOTENCY_CONFLICT' });
    expect(await count()).toBe(3);
  });

  it('scopes the key to the actor', async () => {
    const key = randomUUID();
    const a = await file(filing({ clientRequestKey: key }));
    const b = await file(filing({ clientRequestKey: key }), second);
    expect(a.id).not.toBe(b.id);
  });

  it('files separate reports when no key is sent', async () => {
    const before = await count();
    await file(filing());
    await file(filing());
    expect(await count()).toBe(before + 2);
  });
});
