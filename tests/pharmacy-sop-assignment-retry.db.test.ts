// @vitest-environment node
/**
 * X11c — a retried "assign this procedure" request must not add a second
 * schedule. Runs the real `pharmacySop.createAssignment` procedure on
 * PostgreSQL; only the session gates and audit writes are stubbed.
 *
 * Requires PHARMACY_SOP_TEST_RUNTIME_DATABASE_URL (restricted runtime role),
 * PHARMACY_SOP_TEST_OWNER_DATABASE_URL and PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL
 * (cleanup only) against a disposable migrated database; skipped otherwise.
 */
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { cleanupOrganizations, leftoverRows } from './pharmacy-sop-auto-schedule-fixtures';

const mocks = vi.hoisted(() => ({
  adapter: {
    resolvePharmacySopSite: vi.fn(),
    resolvePharmacySopActor: vi.fn(),
    pharmacySopRolesAt: vi.fn(),
  },
}));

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
vi.mock('@/lib/pharmacy/sop-adapter', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/sop-adapter')>(
    '@/lib/pharmacy/sop-adapter'
  )),
  ...mocks.adapter,
}));

const runtimeUrl = process.env.PHARMACY_SOP_TEST_RUNTIME_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_SOP_TEST_OWNER_DATABASE_URL;
const superuserUrl = process.env.PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL;
const enabled = Boolean(runtimeUrl && ownerUrl && superuserUrl);
if (enabled) process.env.DATABASE_URL = runtimeUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = enabled ? describe : describe.skip;

const run = randomBytes(4).toString('hex');
const ORG = `x11cs_${run}_org`;
const USER = `x11cs_${run}_user`;
const k = (name: string) => `${ORG}_${name}`;
const SITE = {
  pharmacyBranchId: k('pb'),
  sopBranchId: k('rb'),
  timezone: 'Asia/Karachi',
  businessDayCutoff: '00:00',
};
const OWNER = { staffProfileId: k('sp'), displayName: 'Owner', userId: USER };

type Deps = {
  scoped: typeof import('@/lib/tenancy/scoped-db');
  trpc: typeof import('@/server/trpc');
  sopRouter: typeof import('@/server/routers/pharmacy-sop');
  library: typeof import('@/lib/pharmacy/sop-library');
};
let deps: Deps;
let su: Client;
let templateId: string;

async function seed(runtime: Client) {
  const q = (sql: string, params: unknown[] = []) => runtime.query(sql, params);
  await q(
    `SELECT set_config('app.is_platform_admin','true',false),
            set_config('app.current_organization_id','',false)`
  );
  const pack = deps.library.findPharmacySopPack('temperature-log')!;
  await q(
    `INSERT INTO "organizations" ("id","slug","legalName","displayName","updatedAt")
     VALUES ($1,$1,$1,$1,now())`,
    [ORG]
  );
  await q(
    `INSERT INTO "pharmacy_branches" ("id","organizationId","code","name","addressLine","city","provinceCode","updatedAt")
     VALUES ($1,$2,'PB1','Main','1 Road','Lahore','PB',now())`,
    [SITE.pharmacyBranchId, ORG]
  );
  await q(
    `INSERT INTO "restaurant_branches" ("id","organizationId","name","timezone","updatedAt")
     VALUES ($1,$2,'Main · SOP','Asia/Karachi',now())`,
    [SITE.sopBranchId, ORG]
  );
  await q(
    `INSERT INTO "pharmacy_sop_sites" ("id","organizationId","pharmacyBranchId","sopBranchId","enabledByUserId")
     VALUES ($1,$2,$3,$4,$5)`,
    [k('site'), ORG, SITE.pharmacyBranchId, SITE.sopBranchId, USER]
  );
  await q(
    `INSERT INTO "organization_departments" ("id","organizationId","key","name","updatedAt")
     VALUES ($1,$2,'OPERATIONS','Operations',now())`,
    [k('dept'), ORG]
  );
  await q(
    `INSERT INTO "users" ("id","organizationId","name","email","department","title","updatedAt")
     VALUES ($1,$2,'Owner',$3,'OPERATIONS','Assistant',now())`,
    [USER, ORG, `${USER}@example.test`]
  );
  await q(
    `INSERT INTO "restaurant_staff_profiles" ("id","organizationId","displayName","userId","updatedAt")
     VALUES ($1,$2,'Owner',$3,now())`,
    [OWNER.staffProfileId, ORG, USER]
  );
  await q(
    `INSERT INTO "restaurant_sop_templates" ("id","organizationId","name","updatedAt")
     VALUES ($1,$2,$3,now())`,
    [k('tpl'), ORG, pack.name]
  );
  templateId = k('tpl');
  await q(
    `INSERT INTO "restaurant_sop_template_versions" ("id","organizationId","templateId","versionNumber","status","updatedAt")
     VALUES ($1,$2,$3,1,'PUBLISHED',now())`,
    [k('ver'), ORG, k('tpl')]
  );
  for (const [index, step] of pack.steps.entries()) {
    await q(
      `INSERT INTO "restaurant_sop_template_steps" ("id","organizationId","templateVersionId","stepOrder","title","updatedAt")
       VALUES ($1,$2,$3,$4,$5,now())`,
      [k(`tstep${index + 1}`), ORG, k('ver'), index + 1, step.title]
    );
  }
}

function caller() {
  const app = deps.trpc.router({ pharmacySop: deps.sopRouter.pharmacySopRouter });
  return app.createCaller({
    db: deps.scoped.createTenantDb(ORG, USER),
    entitlements: {
      organizationId: ORG,
      enabledModules: ['pharmacy-core', 'pharmacy-safety'],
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
  } as never).pharmacySop;
}

const schedule = {
  frequency: 'DAILY',
  interval: 1,
  daysOfWeek: [],
  monthDay: null,
  startDate: '2026-12-01',
  endDate: null,
  dueTimeMinutes: 480,
  windowMinutes: 600,
  graceMinutes: 15,
} as const;

const count = async () =>
  Number(
    (
      await su.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM "restaurant_sop_assignments" WHERE "organizationId" = $1`,
        [ORG]
      )
    ).rows[0]!.n
  );

describeIfDatabase('X11c pharmacy SOP schedule retry on the real database', () => {
  beforeAll(async () => {
    const [scoped, trpc, sopRouter, library] = await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('@/server/trpc'),
      import('@/server/routers/pharmacy-sop'),
      import('@/lib/pharmacy/sop-library'),
    ]);
    deps = { scoped, trpc, sopRouter, library };
    su = new Client({ connectionString: superuserUrl });
    await su.connect();
    expect(await leftoverRows(su, [ORG])).toBe(0);
    const runtime = new Client({ connectionString: runtimeUrl });
    await runtime.connect();
    try {
      const { rows } = await runtime.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      await seed(runtime);
    } finally {
      await runtime.end();
    }
    mocks.adapter.resolvePharmacySopSite.mockResolvedValue(SITE);
    mocks.adapter.resolvePharmacySopActor.mockResolvedValue(OWNER);
    mocks.adapter.pharmacySopRolesAt.mockResolvedValue(['pharmacy-assistant']);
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

  it('returns the existing schedule for an identical repeat and for concurrent retries', async () => {
    const input = {
      pharmacyBranchId: SITE.pharmacyBranchId,
      templateId,
      target: { type: 'PERSON' as const, userId: USER },
      ...schedule,
    };
    await su.query(
      `INSERT INTO "pharmacy_branch_assignments" ("id","organizationId","branchId","userId","updatedAt")
       VALUES ($1,$2,$3,$4,now())`,
      [k('pba'), ORG, SITE.pharmacyBranchId, USER]
    );
    const first = await caller().createAssignment(input as never);
    const [again, concurrent] = await Promise.all([
      caller().createAssignment(input as never),
      caller().createAssignment(input as never),
    ]);
    expect(again.id).toBe(first.id);
    expect(concurrent.id).toBe(first.id);
    expect(await count()).toBe(1);
  });

  it('still creates a separate schedule when the schedule differs', async () => {
    const before = await count();
    await caller().createAssignment({
      pharmacyBranchId: SITE.pharmacyBranchId,
      templateId,
      target: { type: 'PERSON' as const, userId: USER },
      ...schedule,
      dueTimeMinutes: 600,
    } as never);
    expect(await count()).toBe(before + 1);
  });
});
