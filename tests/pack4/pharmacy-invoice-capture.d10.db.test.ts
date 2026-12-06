// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TRPCContext } from '@/server/trpc';
import type { recordTrpcAudit } from '@/server/audit';

// Audit rows are intentionally append-only. Keep the production audit middleware,
// but intercept its sink so this suite can clean up all of its fixtures.
const auditSink = vi.hoisted(() => vi.fn<typeof recordTrpcAudit>());
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: auditSink,
}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
const run = `d10_${randomUUID().replaceAll('-', '')}`;
const org = { main: `${run}_org_a`, other: `${run}_org_b` };
const branches = {
  assigned: `${run}_branch_a`,
  unassigned: `${run}_branch_b`,
  foreign: `${run}_branch_c`,
  missing: `${run}_absent`,
};
const users = {
  buyer: { id: `${run}_buyer`, organizationId: org.main, branchId: branches.assigned, grant: true },
  viewer: {
    id: `${run}_viewer`,
    organizationId: org.main,
    branchId: branches.assigned,
    grant: false,
  },
  outsider: {
    id: `${run}_outsider`,
    organizationId: org.other,
    branchId: branches.foreign,
    grant: true,
  },
};
const supplierName = 'D10 Synthetic Distributor';
const supplierId = (organizationId: string) => `${organizationId}_supplier`;
const document = {
  contentType: 'application/pdf' as const,
  dataBase64: Buffer.from(
    '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF'
  ).toString('base64'),
};
const actorRateKey = ({ id, organizationId }: (typeof users)[keyof typeof users]) =>
  `pharmacy-invoice-capture:${organizationId}:${id}`;
const tenantRateKey = (organizationId: string) => `pharmacy-invoice-capture:org:${organizationId}`;
const rateKeys = [
  ...Object.values(users).map(actorRateKey),
  ...Object.values(org).map(tenantRateKey),
];

let owner: Client | undefined;
let ownsFixtures = false;
let initialData: unknown;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let runtimeDb: typeof import('@/lib/db').db | undefined;
let callerRouter: ReturnType<typeof makeRouter>;
let adapterSeam: typeof import('@/server/routers/pharmacy-invoice-capture').invoiceCaptureAdapterSeam;
let extractor: ReturnType<typeof makeExtractor>;
let restoreAdapter: (() => void) | undefined;
let adapterAllowed: boolean;
let storedRateKeys: Map<string, string>;

function makeRouter(
  router: typeof import('@/server/trpc').router,
  pharmacyInvoiceCapture: typeof import('@/server/routers/pharmacy-invoice-capture').pharmacyInvoiceCaptureRouter
) {
  return router({ pharmacyInvoiceCapture });
}

function makeExtractor(
  extraction: ReturnType<typeof import('@/lib/pharmacy/invoice-capture').normalizeInvoiceExtraction>
) {
  return vi.fn(async () => extraction);
}

async function businessData(client: Client) {
  const data = [];
  for (const table of [
    'pharmacy_branches',
    'pharmacy_branch_assignments',
    'pharmacy_suppliers',
    'pharmacy_medicines',
    'pharmacy_goods_receipts',
    'pharmacy_goods_receipt_lines',
    'pharmacy_inventory_lots',
    'pharmacy_stock_balances',
    'pharmacy_stock_movements',
  ]) {
    const result = await client.query(
      `SELECT to_jsonb(t) AS data FROM ${table} t WHERE "organizationId" = ANY($1) ORDER BY data`,
      [Object.values(org)]
    );
    data.push(result.rows);
  }
  return data;
}

async function limits(client: Client) {
  return (
    await client.query<{ key: string; count: number }>(
      'SELECT key, count FROM rate_limit_buckets WHERE key = ANY($1) ORDER BY key',
      [[...storedRateKeys.values()]]
    )
  ).rows;
}

async function clearLimits(client: Client) {
  await client.query('DELETE FROM rate_limit_buckets WHERE key = ANY($1)', [
    [...storedRateKeys.values()],
  ]);
}

function read(user: (typeof users)[keyof typeof users], branchId: string, support = false) {
  const { id, organizationId } = user;
  const expiresAt = new Date(Date.now() + 60_000);
  const supportIdentity = support
    ? {
        supportSessionId: `${run}_support`,
        organizationId,
        tenantUserId: id,
        tenantUserRole: 'EMPLOYEE' as const,
        platformUserId: `${run}_platform_operator`,
        expiresAt,
        reason: 'Synthetic invoice training',
      }
    : null;
  return withTenantDb(
    organizationId,
    (db) => {
      const ctx: TRPCContext = {
        db,
        organization: {
          id: organizationId,
          slug: organizationId,
          displayName: 'Synthetic Pharmacy',
          legalName: 'Synthetic Pharmacy',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
          timezone: 'UTC',
          locale: 'en',
          currency: 'PKR',
          seatLimit: 4,
          isDemo: false,
          vertical: 'PHARMACY',
        },
        entitlements: {
          organizationId,
          enabledModules: ['pharmacy-procurement'],
          modules: [],
          limits: {},
          seatLimit: 4,
          activeSeats: 2,
        },
        session: {
          expires: expiresAt.toISOString(),
          user: {
            id,
            organizationId,
            organizationSlug: organizationId,
            organizationStatus: 'ACTIVE',
            name: 'Synthetic Member',
            email: `${id}@example.test`,
            department: 'PHARMACY',
            title: 'Receiving Clerk',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            ...(supportIdentity && {
              isSupportSession: true,
              supportSessionId: supportIdentity.supportSessionId,
              platformUserId: supportIdentity.platformUserId,
            }),
          },
        },
        support: supportIdentity,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      };
      return callerRouter.createCaller(ctx).pharmacyInvoiceCapture.read({ branchId, document });
    },
    { userId: id, skipDrain: true }
  );
}

async function outcome(call: ReturnType<typeof read>) {
  const [result] = await Promise.allSettled([call]);
  if (result.status === 'rejected' && result.reason instanceof TRPCError) {
    return { code: result.reason.code, message: result.reason.message };
  }
  return null;
}

describe.skipIf(!runtimeUrl)('D10 pharmacyInvoiceCapture.read under runtime RLS', () => {
  beforeAll(async () => {
    const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
    if (!runtimeUrl || !ownerUrl) {
      throw new Error('Set TEST_DATABASE_URL and PHARMACY_TEST_OWNER_DATABASE_URL.');
    }
    const runtime = new URL(runtimeUrl);
    const fixture = new URL(ownerUrl);
    const database = decodeURIComponent(runtime.pathname);
    if (
      !/(?:^|[_/-])(?:test|tmp|disposable|e2e)(?:[_-]|$)/i.test(database) ||
      runtime.host !== fixture.host ||
      runtime.pathname !== fixture.pathname ||
      runtime.search ||
      fixture.search
    ) {
      throw new Error('Use separate owner and runtime roles on the same disposable test database.');
    }

    vi.stubEnv('DATABASE_URL', runtimeUrl);
    vi.stubEnv('RATE_LIMIT_STORE', 'postgres');
    const [scoped, trpc, capture, lib, prisma, limiter] = await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('@/server/trpc'),
      import('@/server/routers/pharmacy-invoice-capture'),
      import('@/lib/pharmacy/invoice-capture'),
      import('@/lib/db'),
      import('@/lib/rate-limit'),
    ]);
    withTenantDb = scoped.withTenantDb;
    callerRouter = makeRouter(trpc.router, capture.pharmacyInvoiceCaptureRouter);
    adapterSeam = capture.invoiceCaptureAdapterSeam;
    runtimeDb = prisma.db;
    storedRateKeys = new Map(rateKeys.map((key) => [key, limiter.rateLimitStorageKey(key)]));
    extractor = makeExtractor(
      lib.normalizeInvoiceExtraction('FIXTURE', 'd10', {
        supplier: { value: supplierName, confidence: 0.99 },
        invoiceNumber: { value: 'D10-SYN-001', confidence: 0.99 },
        lines: [],
      })
    );

    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    const roleSql = `
      SELECT current_user AS name, rolsuper, rolbypassrls,
             pg_get_userbyid(datdba) = current_user AS owns,
             current_setting('server_version_num')::int / 10000 AS major
      FROM pg_roles, pg_database
      WHERE rolname = current_user AND datname = current_database()
    `;
    const [ownerRole] = (await owner.query(roleSql)).rows;
    const [runtimeRole] = await withTenantDb(org.main, (db) =>
      db.$queryRawUnsafe<Array<{ name: string }>>(roleSql)
    );
    expect(ownerRole).toMatchObject({
      owns: true,
      rolsuper: false,
      rolbypassrls: false,
      major: 16,
    });
    expect(runtimeRole).toMatchObject({
      owns: false,
      rolsuper: false,
      rolbypassrls: false,
      major: 16,
    });
    expect(runtimeRole!.name).not.toBe(ownerRole.name);

    await owner.query("SET app.is_platform_admin = 'true'");
    ownsFixtures = true;
    for (const id of Object.values(org)) {
      await owner.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"updatedAt")
         VALUES ($1,$1,'Synthetic Pharmacy','Synthetic Pharmacy','PHARMACY','ACTIVE',now())`,
        [id]
      );
      await owner.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
         VALUES ($1,$2,'PHARMACY','Pharmacy',now())`,
        [`${id}_dept`, id]
      );
      await owner.query(
        `INSERT INTO pharmacy_suppliers (id,"organizationId",name,authorized,"updatedAt")
         VALUES ($1,$2,$3,true,now())`,
        [supplierId(id), id, supplierName]
      );
    }
    for (const [id, organizationId] of [
      [branches.assigned, org.main],
      [branches.unassigned, org.main],
      [branches.foreign, org.other],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES ($1,$2,$1,'Synthetic Branch','Synthetic Road','Lahore','PB',now())`,
        [id, organizationId]
      );
    }
    for (const { id, organizationId, branchId, grant } of Object.values(users)) {
      await owner.query(
        `INSERT INTO users (id,"organizationId",name,email,role,status,department,title,"updatedAt")
         VALUES ($1,$2,'Synthetic Member',$3,'EMPLOYEE','ACTIVE','PHARMACY','Receiving Clerk',now())`,
        [id, organizationId, `${id}@example.test`]
      );
      await owner.query(
        `INSERT INTO pharmacy_branch_assignments (id,"organizationId","userId","branchId","updatedAt")
         VALUES ($1,$2,$3,$4,now())`,
        [`${id}_assignment`, organizationId, id, branchId]
      );
      if (grant) {
        await owner.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt")
           VALUES ($1,$2,$3,'pharmacy:procurement','ALLOW','Synthetic test grant',now())`,
          [`${id}_grant`, organizationId, id]
        );
      }
    }
    initialData = await businessData(owner);
  }, 30_000);

  beforeEach(() => {
    adapterAllowed = false;
    extractor.mockClear();
    auditSink.mockClear();
    const guard = vi
      .spyOn(adapterSeam, 'resolve')
      .mockImplementation(() =>
        adapterAllowed ? { name: 'FIXTURE', version: 'd10', extract: extractor } : null
      );
    restoreAdapter = () => guard.mockRestore();
  });

  afterEach(async () => {
    restoreAdapter?.();
    expect(await businessData(owner!)).toEqual(initialData);
    if (!adapterAllowed) {
      expect(extractor).not.toHaveBeenCalled();
      expect(await limits(owner!)).toEqual([]);
      expect(auditSink.mock.calls.filter(([entry]) => entry.outcome === 'SUCCESS')).toEqual([]);
    }
    await clearLimits(owner!);
  });

  afterAll(async () => {
    restoreAdapter?.();
    try {
      if (owner && ownsFixtures) {
        await clearLimits(owner);
        for (const table of [
          'user_permission_overrides',
          'pharmacy_branch_assignments',
          'users',
          'organization_departments',
          'pharmacy_suppliers',
          'pharmacy_branches',
          'organizations',
        ]) {
          const key = table === 'organizations' ? 'id' : '"organizationId"';
          await owner.query(`DELETE FROM ${table} WHERE ${key} = ANY($1)`, [Object.values(org)]);
        }
      }
    } finally {
      await owner?.end();
      await runtimeDb?.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  it('returns the same branch refusal for another business and an unknown branch', async () => {
    const absent = await outcome(read(users.outsider, branches.missing));
    expect(absent).toEqual({ code: 'NOT_FOUND', message: 'That branch is not available.' });
    expect(await outcome(read(users.outsider, branches.assigned))).toEqual(absent);
  });

  // The active-branch lookup ignores the buyer's branch assignments.
  it.fails('returns the same branch refusal for an unassigned and an unknown branch', async () => {
    const absent = await outcome(read(users.buyer, branches.missing));
    expect(absent).toEqual({ code: 'NOT_FOUND', message: 'That branch is not available.' });
    expect(await outcome(read(users.buyer, branches.unassigned))).toEqual(absent);
  });

  it('refuses an assigned member without pharmacy:procurement without revealing branch existence', async () => {
    const denied = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
    expect(await outcome(read(users.viewer, branches.assigned))).toEqual(denied);
    expect(await outcome(read(users.viewer, branches.missing))).toEqual(denied);
  });

  // Intended: support may run pharmacyInvoiceCapture.read (tests/fixtures/support-session-mutation-policy.ts:260).
  it('lets a support session reach the invoice reader', async () => {
    const absent = await outcome(read(users.buyer, branches.missing, true));
    const assigned = await outcome(read(users.buyer, branches.assigned, true));
    expect({ absent, assigned }).toEqual({
      absent: { code: 'NOT_FOUND', message: 'That branch is not available.' },
      assigned: {
        code: 'PRECONDITION_FAILED',
        message: 'Reading invoices is not enabled for this workspace. Enter the lines by hand.',
      },
    });
  });

  it('matches only the assigned buyer’s own supplier in a synthetic proposal', async () => {
    adapterAllowed = true;
    const proposal = await read(users.buyer, branches.assigned);
    expect(proposal).toMatchObject({
      status: 'PROPOSED',
      supplier: { match: { supplierId: supplierId(org.main), name: supplierName } },
      duplicate: null,
    });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(auditSink.mock.calls.map(([entry]) => entry.outcome)).toEqual(['SUCCESS']);
    const buyerKeys = [actorRateKey(users.buyer), tenantRateKey(org.main)]
      .map((key) => storedRateKeys.get(key)!)
      .sort();
    expect(await limits(owner!)).toEqual(buyerKeys.map((key) => ({ key, count: 1 })));
  });

  // An identical retry runs the extraction again and consumes both rate-limit buckets again.
  it.fails('does not consume another extraction or quota slot on identical retry', async () => {
    adapterAllowed = true;
    await read(users.buyer, branches.assigned);
    const first = { extractions: extractor.mock.calls.length, buckets: await limits(owner!) };
    await read(users.buyer, branches.assigned);
    expect({ extractions: extractor.mock.calls.length, buckets: await limits(owner!) }).toEqual(
      first
    );
  });
});
