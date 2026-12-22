// @vitest-environment node
/**
 * P01 — one mutation per HTTP request, against a migrated PostgreSQL reached as the restricted
 * runtime role (neither SUPERUSER nor BYPASSRLS — asserted first).
 *
 * `/api/trpc` runs a request inside ONE `withTenantDb` transaction, a nested `$transaction`
 * reuses it, and every procedure of a batch shares one `ctx.audit`. Two money mutations sent
 * in one POST therefore shared one transaction: row locks, advisory locks and idempotency reads
 * could not separate them. The route now refuses such a batch with HTTP 400 before any
 * transaction is opened, and the app's client sends every mutation on its own request.
 *
 * This drives the REAL route handler, the REAL app router and the REAL `pharmacyApInvoices.pay`
 * through the real tRPC clients. Only the request's actor and tenant resolution are fixed (no
 * Auth.js login), and entitlements are pinned so the finance module is on. Synthetic data only.
 * Skips without a database URL.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createTRPCUntypedClient, httpBatchLink, httpLink, TRPCClientError } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const describeDb = runtimeUrl && ownerUrl ? describe : describe.skip;

const suffix = randomBytes(5).toString('hex');
const id = (label: string) => `p01_${label}_${suffix}`;
const organizationId = id('org');
const branchId = id('branch');
const ownerId = id('owner');

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: vi.fn(async () => ({
    session: {
      expires: new Date(Date.now() + 3_600_000).toISOString(),
      user: {
        id: ownerId,
        organizationId,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
      },
    },
    support: null,
  })),
}));
vi.mock('@/lib/tenancy/host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/host')>()),
  requireOrganizationForRequest: vi.fn(async () => ({
    id: organizationId,
    slug: `p01-${suffix}`,
    displayName: 'P01 fixture',
    legalName: 'P01 fixture',
    status: 'ACTIVE',
    deploymentMode: 'SHARED',
    timezone: 'Asia/Karachi',
    locale: 'en-PK',
    currency: 'PKR',
    seatLimit: 20,
    vertical: 'PHARMACY',
  })),
}));
vi.mock('@/lib/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: vi.fn(async () => ({
    organizationId,
    enabledModules: ['pharmacy-core', 'pharmacy-finance'],
    modules: [],
    limits: {},
    seatLimit: 20,
    activeSeats: 1,
  })),
}));

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  ap: typeof import('@/lib/pharmacy/accounts/ap-invoices');
  aging: typeof import('@/lib/pharmacy/accounts/ap-aging');
  POST: (typeof import('./[trpc]/route'))['POST'];
};
let deps: Deps;
const inTenant = <T>(work: (db: ScopedDb) => Promise<T>) =>
  deps.withTenantDb(organizationId, work, { timeout: 30_000 });

const ENDPOINT = 'http://p01.example.com/api/trpc';
const routeFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  deps.POST(new Request(input as string, init))) as typeof fetch;
/** What the app sends a mutation on: one request per call. */
const unbatched = createTRPCUntypedClient<AnyTRPCRouter>({
  links: [httpLink({ url: ENDPOINT, transformer: superjson, fetch: routeFetch })],
});
/** An outdated or hand-written client that still batches mutations. */
const batching = createTRPCUntypedClient<AnyTRPCRouter>({
  links: [httpBatchLink({ url: ENDPOINT, transformer: superjson, fetch: routeFetch })],
});

const day = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  if (!runtimeUrl || !ownerUrl) return;
  const [scoped, ap, aging, route, guard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/pharmacy/accounts/ap-invoices'),
    import('@/lib/pharmacy/accounts/ap-aging'),
    import('./[trpc]/route'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = { withTenantDb: scoped.withTenantDb, ap, aging, POST: route.POST };
  await guard.assertRlsEnforcingRole(scoped.withPlatformDb);
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`SET app.is_platform_admin = 'true'`);
    await client.query(
      `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt") VALUES ($1,$2,'P01 fixture','P01 fixture','ACTIVE','SHARED',now(),now())`,
      [organizationId, `p01-${suffix}`]
    );
    await client.query(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
      [`${organizationId}_department`, organizationId]
    );
    await client.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'owner','Owner',true,now())`,
      [`${organizationId}_role`, organizationId]
    );
    await client.query(
      `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,'*','ALLOW')`,
      [`${organizationId}_perm`, organizationId, `${organizationId}_role`]
    );
    await client.query(
      `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","createdAt","updatedAt") VALUES ($1,$2,$3,'P01 pharmacy','1 Test Road','Lahore','PB',now(),now())`,
      [branchId, organizationId, `P01-${suffix}`]
    );
    await client.query(
      `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,"updatedAt") VALUES ($1,$2,$3,'P01 Owner',$4,'Pharmacy','Owner','ADMIN',now())`,
      [ownerId, organizationId, `${organizationId}_role`, `${ownerId}@p01.test`]
    );
  } finally {
    await client.end();
  }
}, 120_000);

async function recordBill(n: number, amountMinor: number) {
  const scope = { organizationId, branchId, actorId: ownerId };
  const result = await inTenant((db) =>
    deps.ap.recordApInvoice(db, scope, {
      branchId,
      createKey: `p01-bill-${suffix}-${n}`,
      reference: `P01-${suffix}-${n}`,
      payeeName: 'K-Electric',
      supplierInvoiceRef: `KE-${suffix}-${n}`,
      invoiceDate: day(-10),
      dueDate: day(-3),
      amountMinor,
      currency: 'PKR',
      description: 'Electricity',
      evidenceReference: 'Bill scan',
    })
  );
  return result.invoice;
}

const payInput = (invoiceId: string, n: string, amountMinor: number) => ({
  branchId,
  invoiceId,
  commandKey: `p01-pay-${suffix}-${n}`,
  reference: `PV-${suffix}-${n}`,
  amountMinor,
  paidAt: new Date(Date.now() - 3_600_000).toISOString(),
  fundingAccount: 'BANK' as const,
});

const settlementsOf = (invoiceId: string) =>
  inTenant((db) =>
    db.pharmacyApInvoiceSettlement.findMany({
      where: { organizationId, invoiceId },
      select: { amountMinor: true, status: true },
    })
  );

const outstanding = async (invoiceId: string) => {
  const view = await inTenant((db) =>
    deps.aging.readApAging(db, { organizationId, branchId }, day(0))
  );
  return view.rows.find((row) => row.invoiceId === invoiceId);
};

describeDb('P01 one mutation per HTTP request', () => {
  it('refuses two pharmacyApInvoices.pay calls in one POST with 400 and writes nothing', async () => {
    const bill = await recordBill(1, 100_000);
    const inputs = [payInput(bill.id, '1a', 60_000), payInput(bill.id, '1b', 60_000)];
    const body = Object.fromEntries(inputs.map((input, index) => [index, { json: input }]));

    const response = await deps.POST(
      new Request(`${ENDPOINT}/pharmacyApInvoices.pay,pharmacyApInvoices.pay?batch=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    );

    expect(response.status).toBe(400);
    const envelope = (await response.json()) as {
      error: { json: { message: string; data: { code: string } } };
    };
    expect(envelope.error.json.data.code).toBe('BAD_REQUEST');
    expect(envelope.error.json.message).toMatch(/one mutation per request/i);
    expect(await settlementsOf(bill.id)).toEqual([]);
    expect(await outstanding(bill.id)).toMatchObject({ paidMinor: 0, outstandingMinor: 100_000 });
  });

  it('rejects both promises of a batching client, and nothing is paid', async () => {
    const bill = await recordBill(2, 100_000);
    const settled = await Promise.allSettled([
      batching.mutation('pharmacyApInvoices.pay', payInput(bill.id, '2a', 60_000)),
      batching.mutation('pharmacyApInvoices.pay', payInput(bill.id, '2b', 60_000)),
    ]);

    expect(settled.map((entry) => entry.status)).toEqual(['rejected', 'rejected']);
    for (const entry of settled) {
      const reason = (entry as PromiseRejectedResult).reason as TRPCClientError<AnyTRPCRouter>;
      expect(reason).toBeInstanceOf(TRPCClientError);
      expect(reason.data?.code).toBe('BAD_REQUEST');
    }
    expect(await settlementsOf(bill.id)).toEqual([]);
  });

  it('pays once per request and refuses a sequential payment that would over-settle', async () => {
    const bill = await recordBill(3, 100_000);

    const first = await unbatched.mutation(
      'pharmacyApInvoices.pay',
      payInput(bill.id, '3a', 60_000)
    );
    expect(first).toMatchObject({ invoiceId: bill.id, amountMinor: 60_000 });

    await expect(
      unbatched.mutation('pharmacyApInvoices.pay', payInput(bill.id, '3b', 60_000))
    ).rejects.toBeInstanceOf(TRPCClientError);

    const rows = await settlementsOf(bill.id);
    expect(rows.map((row) => row.amountMinor)).toEqual([60_000]);
    expect(await outstanding(bill.id)).toMatchObject({
      paidMinor: 60_000,
      outstandingMinor: 40_000,
    });
  });

  it('lets only one of two concurrent single-mutation requests settle the same balance', async () => {
    const bill = await recordBill(4, 100_000);

    const settled = await Promise.allSettled([
      unbatched.mutation('pharmacyApInvoices.pay', payInput(bill.id, '4a', 60_000)),
      unbatched.mutation('pharmacyApInvoices.pay', payInput(bill.id, '4b', 60_000)),
    ]);

    expect(settled.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((entry) => entry.status === 'rejected')).toHaveLength(1);
    const rows = await settlementsOf(bill.id);
    expect(rows.map((row) => row.amountMinor)).toEqual([60_000]);
    expect(await outstanding(bill.id)).toMatchObject({
      paidMinor: 60_000,
      outstandingMinor: 40_000,
    });
  });
});
