import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

// The HTTP request scope records failure audits after the database rolls back.
// These savepoint-backed callers stub only that effect, not the resolver or its audit calls.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

type Router =
  (typeof import('@/server/routers/pharmacy-supplier-links'))['pharmacySupplierLinksRouter'];
type Caller = ReturnType<Router['createCaller']>;
type Actor = { org: string; user?: string; branch?: string; support?: boolean };

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.OWNER_DATABASE_URL;
let router: Router;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let disconnect: () => Promise<void>;
let seedDepartments: typeof import('@/lib/test-support/departments').seedDepartments;

const deniedBranch = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const deniedCapability = {
  code: 'FORBIDDEN',
  message: 'You do not have permission for this action.',
};
const deniedSupport = { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
const invalidLink = {
  code: 'NOT_FOUND',
  message: 'This supplier link is invalid, expired, or revoked.',
};
const missingToken = 'd31-no-supplier-token';
const missing = 'd31-absent-reference';

async function inspectConnection(connectionString: string) {
  assertDisposableRlsDatabase(connectionString);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const {
      rows: [role],
    } = await client.query<{
      name: string;
      db: string;
      version: number;
      superuser: boolean;
      bypass: boolean;
      owner: boolean;
    }>(`
      SELECT current_user AS name, current_database() AS db,
             current_setting('server_version_num')::int AS version,
             rolsuper AS superuser, rolbypassrls AS bypass,
             pg_get_userbyid(datdba) = current_user AS owner
      FROM pg_roles JOIN pg_database ON datname = current_database() WHERE rolname = current_user
    `);
    expect(role).toMatchObject({ superuser: false, bypass: false });
    expect(Math.floor(role!.version / 10000)).toBe(16);
    return role!;
  } finally {
    await client.end();
  }
}

async function scope(db: ScopedDb, actor: Actor) {
  await db.$executeRaw`
    SELECT set_config('app.is_platform_admin', 'false', true),
           set_config('app.current_organization_id', ${actor.org}, true),
           set_config('app.current_user_id', ${actor.user ?? ''}, true),
           set_config('app.current_branch_id', ${actor.branch ?? ''}, true)
  `;
}

function context(db: ScopedDb, actor: Actor): TRPCContext {
  return {
    db,
    entitlements: {
      organizationId: actor.org,
      enabledModules: ['pharmacy-procurement'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 3,
    },
    session: actor.user
      ? {
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          user: {
            id: actor.user,
            organizationId: actor.org,
            role: 'EMPLOYEE',
            department: 'LEADERSHIP',
            status: 'ACTIVE',
            isSupportSession: actor.support ?? false,
          },
        }
      : null,
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } as TRPCContext;
}

const stoppedBeforeWrite = 'D31 stopped the resolver before restricted data access';
const intercepted = () => new Error(stoppedBeforeWrite);

function intercept(
  db: ScopedDb,
  stop: (delegate: PropertyKey, operation: PropertyKey, input: unknown) => boolean
): ScopedDb {
  const guarded: ScopedDb = new Proxy(db, {
    get(target, delegate, receiver) {
      // Supplier-token writes run through the nested transaction helper.
      if (delegate === '$transaction') {
        return (run: (inner: ScopedDb) => Promise<unknown>) => run(guarded);
      }
      const model = Reflect.get(target, delegate, receiver);
      if (typeof model === 'function') {
        return (...args: unknown[]) => {
          if (stop(delegate, 'raw', args[0])) throw intercepted();
          return Reflect.apply(model, target, args);
        };
      }
      if (!model || typeof model !== 'object') return model;
      return new Proxy(model, {
        get(inner, operation, modelReceiver) {
          const method = Reflect.get(inner, operation, modelReceiver);
          if (typeof method !== 'function') return method;
          return (...args: unknown[]) => {
            if (stop(delegate, operation, args[0])) throw intercepted();
            return Reflect.apply(method, inner, args);
          };
        },
      });
    },
  });
  return guarded;
}

function blockSupplierWrites(db: ScopedDb) {
  return intercept(
    db,
    (delegate, operation) =>
      delegate === '$queryRaw' ||
      (typeof delegate === 'string' &&
        delegate.startsWith('pharmacySupplier') &&
        ['create', 'update', 'upsert', 'delete'].includes(String(operation)))
  );
}

// The outer transaction owns the fixture lifetime. Each caller gets a new request
// context and savepoint so a failed Prisma write cannot poison the next request.
async function request<T>(
  db: ScopedDb,
  actor: Actor,
  run: (caller: Caller) => T,
  narrowDb: (db: ScopedDb) => ScopedDb = (value) => value
) {
  await db.$executeRaw`SAVEPOINT d31_request`;
  try {
    await scope(db, actor);
    const result = await run(router.createCaller(context(narrowDb(db), actor)));
    await db.$executeRaw`RELEASE SAVEPOINT d31_request`;
    return result;
  } catch (error) {
    await db.$executeRaw`ROLLBACK TO SAVEPOINT d31_request`;
    await db.$executeRaw`RELEASE SAVEPOINT d31_request`;
    throw error;
  }
}

async function seedBusiness(db: ScopedDb, org: string) {
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      legalName: org,
      displayName: org,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  await scope(db, { org });
  await seedDepartments(db, [org], ['LEADERSHIP']);
  const role = await db.organizationRole.create({
    data: {
      organizationId: org,
      key: 'procurement',
      name: 'Fixture procurement',
      permissions: { create: { capability: 'pharmacy:procurement', effect: 'ALLOW' } },
    },
  });
  const home = org + '_home';
  const other = org + '_other';
  for (const branchId of [home, other]) {
    await db.pharmacyBranch.create({
      data: {
        id: branchId,
        code: branchId,
        name: branchId,
        addressLine: 'Fixture premises',
        city: 'Fixture city',
        provinceCode: 'PB',
      },
    });
  }
  const buyer = org + '_buyer';
  const otherBuyer = org + '_other_buyer';
  const noRight = org + '_no_right';
  for (const [user, branch, hasRight] of [
    [buyer, home, true],
    [otherBuyer, other, true],
    [noRight, home, false],
  ] as const) {
    await db.user.create({
      data: {
        id: user,
        name: user,
        email: user + '@example.test',
        department: 'LEADERSHIP',
        title: 'Fixture staff',
        organizationRoleId: hasRight ? role.id : null,
      },
    });
    await db.pharmacyBranchAssignment.create({ data: { branchId: branch, userId: user } });
  }
  return { org, home, other, buyer, otherBuyer, noRight };
}

async function fixture(db: ScopedDb) {
  const prefix = 'd31_' + randomUUID().replaceAll('-', '');
  const a = await seedBusiness(db, prefix + '_a');
  await db.$executeRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
  const b = await seedBusiness(db, prefix + '_b');

  const assigned = { org: a.org, user: a.buyer };
  const otherBranch = { org: a.org, user: a.otherBuyer };
  const otherBusiness = { org: b.org, user: b.buyer };
  const unprivileged = { org: a.org, user: a.noRight };
  const support = { ...assigned, support: true };
  const supplier = prefix + '_supplier';
  const unusedSupplier = prefix + '_unused_supplier';
  const relationship = prefix + '_relationship';
  const order = prefix + '_order';
  const freshOrder = prefix + '_fresh_order';

  await scope(db, assigned);
  for (const id of [supplier, unusedSupplier]) {
    await db.pharmacySupplier.create({ data: { id, name: id, authorized: true } });
  }
  const now = Date.now();
  await db.pharmacySupplierLicence.create({
    data: {
      supplierId: supplier,
      licenceType: 'DRUG_SALE',
      licenceNumber: prefix,
      issuingAuthority: 'Fixture authority',
      issuedAt: new Date(now - 86400000),
      expiresAt: new Date(now + 86400000),
      verifiedAt: new Date(now),
    },
  });
  await db.pharmacySupplierRelationship.create({
    data: { id: relationship, branchId: a.home, supplierId: supplier },
  });
  for (const id of [order, freshOrder]) {
    await db.pharmacyPurchaseOrder.create({
      data: {
        id,
        status: 'SENT',
        reference: id,
        branchId: a.home,
        supplierId: supplier,
        createdByUserId: a.buyer,
      },
    });
  }
  const { token } = await request(db, assigned, (c) =>
    c.issue({
      branchId: a.home,
      relationshipId: relationship,
      purchaseOrderId: order,
    })
  );
  const link = await db.pharmacySupplierActionLink.findFirstOrThrow({
    where: { purchaseOrderId: order },
    select: { id: true },
  });
  const proposal = await request(db, { org: a.org, branch: a.home }, (c) =>
    c.submit({
      token,
      kind: 'SUBSTITUTION_PROPOSAL',
      idempotencyKey: 'fixture-proposal',
      payload: { proposal: true },
    })
  );

  return {
    assigned,
    otherBranch,
    otherBusiness,
    unprivileged,
    support,
    orgs: [a.org, b.org],
    branch: a.home,
    otherBranchId: a.other,
    supplier: unusedSupplier,
    relationship,
    order: freshOrder,
    linkedOrder: order,
    link: link.id,
    proposal: proposal.id,
    token,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Mutation = (caller: Caller, f: Fixture, absent?: boolean) => Promise<unknown>;

const staff = {
  createRelationship: (c, f, absent = false) =>
    c.createRelationship({
      branchId: absent ? missing : f.branch,
      supplierId: absent ? missing : f.supplier,
    }),
  issue: (c, f, absent = false) =>
    c.issue({
      branchId: absent ? missing : f.branch,
      relationshipId: absent ? missing : f.relationship,
      purchaseOrderId: absent ? missing : f.order,
    }),
  revoke: (c, f, absent = false) => c.revoke({ linkId: absent ? missing : f.link }),
  recordManual: (c, f, absent = false) =>
    c.recordManual({
      branchId: absent ? missing : f.branch,
      actionLinkId: absent ? missing : f.link,
      kind: 'ACKNOWLEDGEMENT',
      source: 'PHONE',
      sourceEvidence: 'Synthetic delivery confirmation',
      idempotencyKey: 'd31-manual',
      payload: {},
    }),
  approveProposal: (c, f, absent = false) =>
    c.approveProposal({
      branchId: absent ? missing : f.branch,
      submissionId: absent ? missing : f.proposal,
      approved: true,
    }),
} satisfies Record<string, Mutation>;

const tokenCalls = {
  get: (caller: Caller, token: string) => caller.get({ token }),
  submit: (caller: Caller, token: string) =>
    caller.submit({
      token,
      kind: 'ACKNOWLEDGEMENT',
      idempotencyKey: 'd31-submit',
      payload: {},
    }),
};

async function snapshot(db: ScopedDb, f: Fixture) {
  const state = [];
  for (const org of f.orgs) {
    await scope(db, { org });
    const sort = { orderBy: { id: 'asc' as const } };
    state.push({
      relationships: await db.pharmacySupplierRelationship.findMany(sort),
      links: await db.pharmacySupplierActionLink.findMany({
        ...sort,
        omit: { tokenHash: true },
      }),
      submissions: await db.pharmacySupplierSubmission.findMany(sort),
      approvals: await db.pharmacySupplierSubmissionApproval.findMany(sort),
    });
  }
  return state;
}

const rollback = new Error('Roll back the D31 fixtures and append-only evidence');
async function inFixture(run: (db: ScopedDb, f: Fixture) => Promise<void>) {
  try {
    await withPlatformDb(async (db) => {
      await run(db, await fixture(db));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function expectOpaque(
  db: ScopedDb,
  f: Fixture,
  hidden: () => Promise<unknown>,
  absent: () => Promise<unknown>,
  expected: { code: string; message: string }
) {
  const before = await snapshot(db, f);
  await expect(hidden()).rejects.toMatchObject(expected);
  await expect(absent()).rejects.toMatchObject(expected);
  expect(await snapshot(db, f)).toEqual(before);
}

export function suite(name: string, cases: () => void) {
  describe.skipIf(!runtimeUrl)(name, () => {
    beforeAll(async () => {
      if (!ownerUrl) throw new Error('OWNER_DATABASE_URL is required with TEST_DATABASE_URL');
      const owner = await inspectConnection(ownerUrl);
      const runtime = await inspectConnection(runtimeUrl!);
      expect(owner.owner).toBe(true);
      expect(runtime.owner).toBe(false);
      expect(runtime.db).toBe(owner.db);
      expect(runtime.name).not.toBe(owner.name);
      vi.stubEnv('DATABASE_URL', runtimeUrl);
      vi.stubEnv('AUTH_SECRET', randomUUID());
      ({ withPlatformDb } = await import('@/lib/tenancy/scoped-db'));
      ({ seedDepartments } = await import('@/lib/test-support/departments'));
      ({ pharmacySupplierLinksRouter: router } =
        await import('@/server/routers/pharmacy-supplier-links'));
      const { db } = await import('@/lib/db');
      disconnect = () => db.$disconnect();
    });

    afterAll(async () => {
      try {
        await disconnect?.();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    cases();
  });
}

export {
  blockSupplierWrites,
  deniedBranch,
  deniedCapability,
  deniedSupport,
  expectOpaque,
  inFixture,
  intercept,
  invalidLink,
  missingToken,
  request,
  snapshot,
  staff,
  stoppedBeforeWrite,
  tokenCalls,
};
