// @vitest-environment node
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

export const replayDb = new AsyncLocalStorage<{ db: ScopedDb; tenant: Tenant }>();
vi.mock('server-only', () => ({}));
// Sandbox normally commits append-only rows in fresh transactions. Retain the same runtime
// SQL in the rollback transaction for this serial fixture, without testing commit boundaries.
vi.mock('@/lib/tenancy/scoped-db', async (load) => {
  const real = await load<typeof import('@/lib/tenancy/scoped-db')>();
  return {
    ...real,
    withTenantDb: async (...args: Parameters<typeof real.withTenantDb>) => {
      const active = replayDb.getStore();
      if (!active) return real.withTenantDb(...args);
      const [org, run, options] = args;
      expect(org).toBe(active.tenant.org);
      expect(options?.userId).toBe(active.tenant.users.admin);
      await scope(active.db, active.tenant, 'admin');
      return run(active.db);
    },
  };
});
// Provider recommendation generation is deterministic. This suite never calls an AI provider.
vi.mock('@/lib/ai/growth-recommendations', async (load) => ({
  ...(await load<typeof import('@/lib/ai/growth-recommendations')>()),
  generateGrowthRecommendations: async (input: unknown) => ({
    schemaVersion: 1,
    status: 'INSUFFICIENT_DATA',
    failureCode: 'SPARSE',
    provider: null,
    model: null,
    inputHash: 'a'.repeat(64),
    input,
    output: null,
  }),
}));
// Licensing is fixed independently of the permission under test. No platform catalog writes.
vi.mock('@/lib/entitlements', async (load) => ({
  ...(await load<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async (organizationId: string) => ({
    organizationId,
    enabledModules: ['pharmacy-crm'],
  }),
}));
// Audit persists separately in production and isn't part of the business-state comparison.
vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

type Router = (typeof import('@/server/routers/pharmacy-marketing'))['pharmacyMarketingRouter'];
type Caller = ReturnType<Router['createCaller']>;
export type Procedure = keyof Caller;
type Role = 'admin' | 'adminDenied' | 'financialDenied' | 'operationalDenied';
type Access = 'normal' | 'stop-at-branch' | 'assigned-only' | 'growth-stub' | 'support';
const runtimeUrl = process.env.TEST_DATABASE_URL;
export const suite = runtimeUrl ? describe : describe.skip;
export let router: Router;
let platform: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let close: (() => Promise<void>) | undefined;

export const from = new Date('2025-01-01T00:00:00Z');
export const cutoff = new Date('2025-01-02T00:00:00Z');
export const future = () => new Date(Date.now() + 86_400_000);
const message = 'Visit our store for a synthetic retail event. Reply STOP to opt out.';
export const settings = {
  weeklyMax: 2,
  monthlyMax: 4,
  quietStartHour: 22,
  quietEndHour: 9,
  blockRatePauseBps: 100,
  blockRateMinSample: 10,
};
export const template = { name: 'Synthetic template', body: message, reviewed: true as const };
export const draft = (templateId: string) => ({
  name: 'Synthetic draft',
  templateId,
  definition: {
    version: 1 as const,
    all: [{ field: 'receiptCount' as const, operator: 'gte' as const, value: 1 }],
  },
  scheduledAt: cutoff,
  quietHours: { startHour: 22, endHour: 9 },
  frequencyCap: { max: 1, windowDays: 7 },
  promotesRegulatedItem: false as const,
});

export function target(branchId: string = randomUUID()) {
  return {
    branchId,
    campaignId: randomUUID(),
    templateId: randomUUID(),
    insightId: randomUUID(),
    voucherId: randomUUID(),
  };
}
type Target = ReturnType<typeof target>;

export const cases = {
  basketHistory: (c, { branchId }) => c.basketHistory({ branchId }),
  generateBaskets: (c, { branchId }) =>
    c.generateBaskets({
      branchId,
      from,
      cutoff,
      config: {
        minimumPairCount: 2,
        minimumSupport: 0.1,
        minimumConfidence: 0.5,
        minimumLift: 1,
        maximumProposals: 2,
      },
    }),
  reviewBasket: (c, { branchId, insightId }) =>
    c.reviewBasket({ branchId, insightId, recommendation: 0, decision: 'REJECT' }),
  growthHistory: (c, { branchId }) => c.growthHistory({ branchId }),
  generateGrowth: (c, { branchId }) => c.generateGrowth({ branchId, from, cutoff }),
  reviewGrowth: (c, { branchId, insightId }) =>
    c.reviewGrowth({ branchId, insightId, recommendation: 0, decision: 'REJECT' }),
  branches: (c) => c.branches(),
  history: (c, { branchId }) => c.history({ branchId }),
  sendPolicy: (c, { branchId }) => c.sendPolicy({ branchId }),
  updateSendPolicy: (c, { branchId }) => c.updateSendPolicy({ branchId, ...settings }),
  resumeSending: (c, { branchId }) => c.resumeSending({ branchId }),
  approveTemplate: (c, { branchId }) => c.approveTemplate({ branchId, ...template }),
  vouchers: (c, { branchId }) => c.vouchers({ branchId }),
  voucherApprovers: (c, { branchId }) => c.voucherApprovers({ branchId }),
  issueVoucher: (c, { branchId }) =>
    c.issueVoucher({
      branchId,
      code: 'D11-SYNTHETIC',
      name: 'Synthetic voucher',
      body: message,
      discountMinor: 100,
      maxUses: 2,
      validUntil: future(),
      reviewed: true,
    }),
  revokeVoucher: (c, { branchId, voucherId }) =>
    c.revokeVoucher({ branchId, voucherId, reason: 'Synthetic revocation' }),
  createDraft: (c, { branchId, templateId }) => c.createDraft({ branchId, ...draft(templateId) }),
  review: (c, { branchId, campaignId }) => c.review({ branchId, campaignId }),
  approve: (c, { branchId, campaignId }) => c.approve({ branchId, campaignId }),
  preview: (c, { branchId, campaignId }) => c.preview({ branchId, campaignId }),
  capture: (c, { branchId, campaignId }) => c.capture({ branchId, campaignId }),
  deliveryHistory: (c, { branchId, campaignId }) => c.deliveryHistory({ branchId, campaignId }),
  sandboxDue: (c, { branchId, campaignId }) =>
    c.sandboxDue({ branchId, campaignIds: [campaignId], requestKey: 'd11-synthetic' }),
  sandbox: (c, { branchId, campaignId }) =>
    c.sandbox({ branchId, campaignId, requestKey: 'd11-synthetic' }),
  attributeReceipts: (c, { branchId }) => c.attributeReceipts({ branchId, from, cutoff }),
  assist: (c, { branchId }) => c.assist({ branchId, occasion: 'STORE_UPDATE', tone: 'FRIENDLY' }),
  profileHealth: (c, { branchId }) =>
    c.profileHealth({
      branchId,
      facts: {
        primaryCategoryIsPharmacy: true,
        phoneListed: false,
        websiteOrOrderLinkListed: false,
        descriptionPresent: true,
        holidayHoursSet: false,
        hoursConfirmedDaysAgo: null,
        photoCount: 0,
        unansweredReviews: 0,
      },
      config: { maximumHoursAgeDays: 30, minimumPhotos: 1, maximumUnansweredReviews: 0 },
    }),
  reviewReply: (c, { branchId }) => c.reviewReply({ branchId, rating: 5, tone: 'FRIENDLY' }),
} satisfies Record<Procedure, (caller: Caller, target: Target) => Promise<unknown>>;

export const queries = new Set<Procedure>([
  'basketHistory',
  'growthHistory',
  'branches',
  'history',
  'sendPolicy',
  'vouchers',
  'voucherApprovers',
  'review',
  'preview',
  'deliveryHistory',
]);
export const growth = new Set<Procedure>([
  'basketHistory',
  'generateBaskets',
  'reviewBasket',
  'growthHistory',
  'generateGrowth',
  'reviewGrowth',
]);
export const adminMessage =
  'An owner account is required. Ask a workspace owner to open Marketing.';
export const branchMessage =
  'An active pharmacy branch is required. Activate a branch or ask for access to one.';
const guardStop = 'D11_STOP_BEFORE_BUSINESS_OPERATION';
const aborted = Symbol('D11 roll back synthetic fixtures');

type Tenant = { org: string; assigned: Target; other: Target; users: Record<Role, string> };

export async function scope(db: ScopedDb, tenant: Tenant, role: Role) {
  await db.$queryRawUnsafe(
    `SELECT set_config('app.is_platform_admin','false',true),
            set_config('app.current_organization_id',$1,true),
            set_config('app.current_user_id',$2,true),
            set_config('app.current_branch_id',$3,true)`,
    tenant.org,
    tenant.users[role],
    tenant.assigned.branchId
  );
}

async function seed(db: ScopedDb): Promise<Tenant> {
  await db.$queryRawUnsafe("SELECT set_config('app.is_platform_admin','true',true)");
  const org = randomUUID();
  const assigned = target();
  const other = target();
  const users = {
    admin: randomUUID(),
    adminDenied: randomUUID(),
    financialDenied: randomUUID(),
    operationalDenied: randomUUID(),
  };
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      vertical: 'PHARMACY',
      legalName: 'Synthetic D11',
      askFathomEnabled: false,
      displayName: 'Synthetic D11',
    },
  });
  await db.organizationDepartment.create({
    data: { organizationId: org, key: 'PHARMACY', name: 'Pharmacy' },
  });
  for (const [role, id] of Object.entries(users)) {
    await db.user.create({
      data: {
        id,
        organizationId: org,
        role: 'ADMIN',
        status: 'ACTIVE',
        name: 'Synthetic D11',
        email: `${id}@example.test`,
        department: 'PHARMACY',
        title: 'Synthetic administrator',
      },
    });
    for (const capability of ['admin:access', 'reports:financial', 'reports:operational']) {
      const denied =
        (role === 'adminDenied' && capability === 'admin:access') ||
        (role === 'financialDenied' && capability === 'reports:financial') ||
        (role === 'operationalDenied' && capability === 'reports:operational');
      await db.userPermissionOverride.create({
        data: {
          organizationId: org,
          userId: id,
          capability,
          effect: denied ? 'DENY' : 'ALLOW',
          reason: 'D11 fixture',
        },
      });
    }
  }
  for (const branch of [assigned, other]) {
    const id = branch.branchId;
    await db.pharmacyBranch.create({
      data: {
        id,
        organizationId: org,
        name: 'Synthetic D11 branch',
        code: id,
        addressLine: '1 Synthetic Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await db.pharmacyMarketingTemplate.create({
      data: {
        id: branch.templateId,
        organizationId: org,
        branchId: id,
        channel: 'WHATSAPP',
        name: template.name,
        body: template.body,
        approvedByUserId: users.admin,
        approvedAt: cutoff,
      },
    });
    const segment = await db.pharmacyMarketingSegment.create({
      data: {
        organizationId: org,
        branchId: id,
        name: 'Synthetic D11 segment',
        definition: draft(branch.templateId).definition,
        createdByUserId: users.admin,
      },
    });
    const input = draft(branch.templateId);
    await db.pharmacyCampaign.create({
      data: {
        id: branch.campaignId,
        organizationId: org,
        branchId: id,
        segmentId: segment.id,
        templateId: branch.templateId,
        name: input.name,
        scheduledAt: cutoff,
        quietHours: input.quietHours,
        frequencyCap: input.frequencyCap,
        promotesRegulatedItem: false,
        status: 'DRAFT',
      },
    });
  }
  await db.pharmacyBranchAssignment.createMany({
    data: Object.values(users).map((userId) => ({
      organizationId: org,
      userId,
      branchId: assigned.branchId,
    })),
  });
  return { org, assigned, other, users };
}

export async function fixtures(
  run: (db: ScopedDb, home: Tenant, outsider: Tenant) => Promise<void>
) {
  try {
    await platform(async (db) => {
      const home = await seed(db);
      const outsider = await seed(db);
      await run(db, home, outsider);
      throw aborted;
    });
  } catch (error) {
    if (error !== aborted) throw error;
  }
}

export async function caller(
  db: ScopedDb,
  tenant: Tenant,
  role: Role = 'admin',
  access: Access = 'normal'
) {
  await scope(db, tenant, role);
  const userId = tenant.users[role];
  const assigned = { branchAssignments: { some: { userId, active: true } } };
  const scopedBranch = {
    findFirst: async (args: Prisma.PharmacyBranchFindFirstArgs) => {
      // Inspect the proposed branch lookup without running it if it lacks assignment scope.
      if (access === 'stop-at-branch' && !args.where?.branchAssignments) throw new Error(guardStop);
      if (access === 'growth-stub')
        return args.where?.branchAssignments ? null : { id: args.where?.id };
      return db.pharmacyBranch.findFirst({ ...args, where: { AND: [args.where ?? {}, assigned] } });
    },
    findMany: async (args: Prisma.PharmacyBranchFindManyArgs) => {
      if (access === 'stop-at-branch' && !args.where?.branchAssignments) throw new Error(guardStop); // Do not execute an unscoped list.
      return db.pharmacyBranch.findMany({ ...args, where: { AND: [args.where ?? {}, assigned] } });
    },
  };
  const requestDb: ScopedDb = new Proxy(db, {
    get: (inner, key, receiver) => {
      if (key === 'then') return undefined;
      // Only the ordinary permission lookup is allowed. Block before reading the branch or running business operations.
      if (access === 'support' && key !== 'user') throw new Error(guardStop);
      if (key === '$transaction' && (access === 'growth-stub' || access === 'assigned-only'))
        return (run: (tx: ScopedDb) => Promise<unknown>) => run(requestDb);
      if (key === 'pharmacyBranch' && access !== 'normal') return scopedBranch;
      return Reflect.get(inner, key, receiver);
    },
  });
  const context = {
    db: requestDb,
    entitlements: { organizationId: tenant.org, enabledModules: ['pharmacy-crm'], modules: [] },
    organization: { id: tenant.org },
    session: {
      expires: future().toISOString(),
      user: {
        id: userId,
        organizationId: tenant.org,
        role: 'ADMIN',
        status: 'ACTIVE',
        ...(access === 'support'
          ? {
              isSupportSession: true,
              supportSessionId: 'd11-support',
              platformUserId: 'd11-operator',
            }
          : {}),
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return router.createCaller(context);
}

const stateTables = [
  'pharmacy_marketing_segments',
  'pharmacy_marketing_templates',
  'pharmacy_campaigns',
  'pharmacy_marketing_send_policies',
  'pharmacy_campaign_captures',
  'pharmacy_campaign_exclusions',
  'pharmacy_campaign_attributions',
  'pharmacy_campaign_dispatch_attempts',
  'pharmacy_campaign_delivery_events',
  'pharmacy_vouchers',
  'growth_insights',
  'pharmacy_growth_reviews',
] as const;

export async function snapshot(db: ScopedDb, ...tenants: Tenant[]) {
  const results = [];
  for (const tenant of tenants) {
    await scope(db, tenant, 'admin');
    await db.$queryRawUnsafe("SELECT set_config('app.current_branch_id','',true)");
    results.push(
      await Promise.all(
        stateTables.map((table) =>
          db.$queryRawUnsafe(
            `SELECT to_jsonb(t) AS row FROM ${table} t WHERE "organizationId" = $1 ORDER BY id`,
            tenant.org
          )
        )
      )
    );
  }
  return results;
}

export async function refusal(fn: () => Promise<unknown>, message: string) {
  await expect(fn()).rejects.toMatchObject({ code: 'FORBIDDEN', message });
}

export function setupDatabase() {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', runtimeUrl);
    ({ withPlatformDb: platform } = await import('@/lib/tenancy/scoped-db'));
    ({ pharmacyMarketingRouter: router } = await import('@/server/routers/pharmacy-marketing'));
    const { db } = await import('@/lib/db');
    close = () => db.$disconnect();
    const [roles] = await db.$queryRaw<
      Array<{
        version: number;
        owner: string;
        runtime: string;
        ownerElevated: boolean;
        runtimeElevated: boolean;
      }>
    >`
      SELECT current_setting('server_version_num')::int / 10000 AS version,
             own.rolname AS owner, rt.rolname AS runtime,
             (own.rolsuper OR own.rolbypassrls) AS "ownerElevated",
             (rt.rolsuper OR rt.rolbypassrls) AS "runtimeElevated"
      FROM pg_catalog.pg_class t
      JOIN pg_catalog.pg_roles own ON own.oid = t.relowner
      JOIN pg_catalog.pg_roles rt ON rt.rolname = current_user
      WHERE t.oid = 'public.organizations'::regclass
    `;
    expect(roles).toMatchObject({ version: 16, ownerElevated: false, runtimeElevated: false });
    expect(roles?.owner).not.toBe(roles?.runtime);
  }, 30_000);

  afterAll(async () => {
    await close?.();
    vi.unstubAllEnvs();
  });
}
