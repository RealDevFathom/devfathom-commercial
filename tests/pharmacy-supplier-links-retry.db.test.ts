// @vitest-environment node
/**
 * X11c — supplier proposal approval is one decision per submission, and revoke
 * is final and does not reveal links at branches the caller cannot act at.
 * Runs the real `pharmacySupplierLinks` procedures on PostgreSQL; only the
 * session gates and audit writes are stubbed.
 *
 * Requires PHARMACY_SOP_TEST_RUNTIME_DATABASE_URL (restricted runtime role),
 * PHARMACY_SOP_TEST_OWNER_DATABASE_URL and PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL
 * (cleanup only) against a disposable migrated database; skipped otherwise.
 */
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { cleanupOrganizations, leftoverRows } from './pharmacy-sop-auto-schedule-fixtures';

vi.mock('server-only', () => ({}));
vi.mock('@/server/audit', async () => ({
  ...(await vi.importActual<typeof import('@/server/audit')>('@/server/audit')),
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async () => true),
}));

const runtimeUrl = process.env.PHARMACY_SOP_TEST_RUNTIME_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_SOP_TEST_OWNER_DATABASE_URL;
const superuserUrl = process.env.PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL;
const enabled = Boolean(runtimeUrl && ownerUrl && superuserUrl);
if (enabled) process.env.DATABASE_URL = runtimeUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = enabled ? describe : describe.skip;

const run = randomBytes(4).toString('hex');
const ORG = `x11cl_${run}_org`;
const USER = `x11cl_${run}_user`;
const k = (name: string) => `${ORG}_${name}`;

type Deps = {
  scoped: typeof import('@/lib/tenancy/scoped-db');
  trpc: typeof import('@/server/trpc');
  links: typeof import('@/server/routers/pharmacy-supplier-links');
};
let deps: Deps;
let su: Client;

async function seed(runtime: Client) {
  const q = (sql: string, params: unknown[] = []) => runtime.query(sql, params);
  await q(
    `SELECT set_config('app.is_platform_admin','true',false),
            set_config('app.current_organization_id','',false)`
  );
  await q(
    `INSERT INTO "organizations" ("id","slug","legalName","displayName","updatedAt")
     VALUES ($1,$1,$1,$1,now())`,
    [ORG]
  );
  for (const b of ['a', 'b']) {
    await q(
      `INSERT INTO "pharmacy_branches" ("id","organizationId","code","name","addressLine","city","provinceCode","updatedAt")
       VALUES ($1,$2,$3,$3,'1 Road','Lahore','PB',now())`,
      [k(`pb_${b}`), ORG, `P${b}`]
    );
  }
  await q(
    `INSERT INTO "organization_departments" ("id","organizationId","key","name","updatedAt")
     VALUES ($1,$2,'OPERATIONS','Operations',now())`,
    [k('dept'), ORG]
  );
  await q(
    `INSERT INTO "users" ("id","organizationId","name","email","department","title","updatedAt")
     VALUES ($1,$2,'Buyer',$3,'OPERATIONS','Assistant',now())`,
    [USER, ORG, `${USER}@example.test`]
  );
  await q(
    `INSERT INTO "pharmacy_branch_assignments" ("id","organizationId","branchId","userId","updatedAt")
     VALUES ($1,$2,$3,$4,now())`,
    [k('pba'), ORG, k('pb_a'), USER]
  );
  await q(
    `INSERT INTO "pharmacy_suppliers" ("id","organizationId","name","authorized","updatedAt") VALUES ($1,$2,'Supplier',true,now())`,
    [k('sup'), ORG]
  );
  await q(
    `INSERT INTO "pharmacy_supplier_licences" ("id","organizationId","supplierId","licenceType","licenceNumber","issuingAuthority","issuedAt","expiresAt","verifiedAt","verifiedByUserId","recordedByUserId")
     VALUES ($1,$2,$3,'DRAP','L-1','DRAP',now() - interval '1 year',now() + interval '1 year',now(),$4,$4)`,
    [k('lic'), ORG, k('sup'), USER]
  );
  for (const b of ['a', 'b']) {
    await q(
      `INSERT INTO "pharmacy_supplier_relationships" ("id","organizationId","branchId","supplierId")
       VALUES ($1,$2,$3,$4)`,
      [k(`rel_${b}`), ORG, k(`pb_${b}`), k('sup')]
    );
    await q(
      `INSERT INTO "pharmacy_purchase_orders" ("id","organizationId","branchId","reference","supplierId","createdByUserId","updatedAt")
       VALUES ($1,$2,$3,$1,$4,$5,now())`,
      [k(`po_${b}`), ORG, k(`pb_${b}`), k('sup'), USER]
    );
    await q(
      `INSERT INTO "pharmacy_supplier_action_links" ("id","organizationId","branchId","supplierRelationshipId","purchaseOrderId","tokenHash","expiresAt","createdByUserId")
       VALUES ($1,$2,$3,$4,$5,$6,now() + interval '7 days',$7)`,
      [k(`link_${b}`), ORG, k(`pb_${b}`), k(`rel_${b}`), k(`po_${b}`), `${k(`hash_${b}`)}`, USER]
    );
  }
  await q(
    `INSERT INTO "pharmacy_supplier_submissions" ("id","organizationId","branchId","actionLinkId","versionGroupId","version","kind","source","idempotencyKey","payload")
     VALUES ($1,$2,$3,$4,$1,1,'SUBSTITUTION_PROPOSAL','PHONE','key1','{}')`,
    [k('sub'), ORG, k('pb_a'), k('link_a')]
  );
}

function caller() {
  const app = deps.trpc.router({ links: deps.links.pharmacySupplierLinksRouter });
  return app.createCaller({
    db: deps.scoped.createTenantDb(ORG, USER),
    entitlements: {
      organizationId: ORG,
      enabledModules: ['pharmacy-core', 'pharmacy-purchasing'],
      modules: [],
      limits: {},
      activeSeats: 1,
      seatLimit: 10,
    },
    session: {
      expires: 'later',
      user: {
        id: USER,
        organizationId: ORG,
        role: 'EMPLOYEE',
        department: 'OPERATIONS',
        status: 'ACTIVE',
      },
    },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never).links;
}

describeIfDatabase('X11c supplier links retry on the real database', () => {
  beforeAll(async () => {
    const [scoped, trpc, links] = await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('@/server/trpc'),
      import('@/server/routers/pharmacy-supplier-links'),
    ]);
    deps = { scoped, trpc, links };
    su = new Client({ connectionString: superuserUrl });
    await su.connect();
    expect(await leftoverRows(su, [ORG])).toBe(0);
    const runtime = new Client({ connectionString: runtimeUrl });
    await runtime.connect();
    try {
      await seed(runtime);
    } finally {
      await runtime.end();
    }
  }, 120_000);

  afterAll(async () => {
    if (!su) return;
    try {
      await cleanupOrganizations(su, [ORG]);
      expect(await leftoverRows(su, [ORG])).toBe(0);
    } finally {
      await su.end();
    }
  }, 120_000);

  const approvals = async () =>
    (
      await su.query(
        `SELECT "id" FROM "pharmacy_supplier_submission_approvals" WHERE "organizationId" = $1`,
        [ORG]
      )
    ).rows.length;

  it('records one decision per submission and returns it on an identical repeat', async () => {
    const input = { submissionId: k('sub'), branchId: k('pb_a'), approved: true, reason: 'ok' };
    const first = await caller().approveProposal(input);
    const [again, concurrent] = await Promise.all([
      caller().approveProposal(input),
      caller().approveProposal(input),
    ]);
    expect(again.id).toBe(first.id);
    expect(concurrent.id).toBe(first.id);
    expect(await approvals()).toBe(1);
  });

  it('refuses a different decision once one is recorded', async () => {
    await expect(
      caller().approveProposal({ submissionId: k('sub'), branchId: k('pb_a'), approved: false })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await approvals()).toBe(1);
  });

  it('keeps the first revokedAt on a repeat revoke', async () => {
    const first = await caller().revoke({ linkId: k('link_a') });
    expect(first.revokedAt).toBeInstanceOf(Date);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const again = await caller().revoke({ linkId: k('link_a') });
    expect(again.revokedAt).toEqual(first.revokedAt);
  });

  it('answers a link in an unassigned branch like an absent link and leaves it untouched', async () => {
    const absent = await caller()
      .revoke({ linkId: k('no_such_link') })
      .catch((error: unknown) => error);
    const unassigned = await caller()
      .revoke({ linkId: k('link_b') })
      .catch((error: unknown) => error);
    expect(absent).toMatchObject({ code: 'NOT_FOUND' });
    expect(unassigned).toMatchObject({
      code: 'NOT_FOUND',
      message: (absent as Error).message,
    });
    const row = await su.query(
      `SELECT "revokedAt" FROM "pharmacy_supplier_action_links" WHERE "id" = $1`,
      [k('link_b')]
    );
    expect(row.rows[0].revokedAt).toBeNull();
  });
});
