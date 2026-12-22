/**
 * @vitest-environment node
 *
 * X1: drawer cash movements (paid-in / paid-out) are idempotent, against a REAL migrated
 * PostgreSQL, through the real router, each call in its own tenant transaction.
 *
 * Requires TEST_DATABASE_URL: a disposable, migrated database reached as the
 * restricted runtime role (neither SUPERUSER nor BYPASSRLS — asserted first).
 * Without it the suite reports itself skipped rather than passing vacuously.
 * Only the web identity boundary and the audit row write are stubbed; the
 * database client is the application's own (`@/lib/db`), whose transaction
 * wrapper issues the day lock's `pg_advisory_xact_lock` without decoding void.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceToday } from '@/lib/timezone';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
// `@/lib/db` reads DATABASE_URL on first use; everything that reaches it is
// imported inside the suite, after this line.
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;
const suffix = randomBytes(6).toString('hex');
const ORG = `x1_org_a_${suffix}`;
const OTHER_ORG = `x1_org_b_${suffix}`;
const BRANCH_A = `x1_branch_a_${suffix}`;
const BRANCH_A2 = `x1_branch_a2_${suffix}`;
const BRANCH_B = `x1_branch_b_${suffix}`;
const ACTOR = `x1_actor_a_${suffix}`;
const OTHER_ACTOR = `x1_actor_b_${suffix}`;
const businessDate = new Date(`${workspaceToday('America/Chicago')}T00:00:00.000Z`);

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
let withPlatformDb: (typeof import('@/lib/tenancy/scoped-db'))['withPlatformDb'];
const drawers: Record<string, string> = {};

async function sales(db: ScopedDb, org: string, actor: string) {
  const { pharmacySalesRouter } = await import('./pharmacy-sales');
  return pharmacySalesRouter.createCaller({
    db,
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-core', 'pharmacy-counter'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: { id: actor, role: 'ADMIN', status: 'ACTIVE', organizationId: org },
    },
    organization: { id: org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

/** One request: the organisation's administrator, in its own tenant transaction. */
function asAdmin<T>(
  run: (caller: Awaited<ReturnType<typeof sales>>) => Promise<T>,
  org = ORG,
  actor = ACTOR
): Promise<T> {
  return withTenantDb(org, async (db) => run(await sales(db, org, actor)), { userId: actor });
}

async function movementRows(drawerSessionId: string, org = ORG) {
  return withTenantDb(org, (db) =>
    db.pharmacyDrawerMovement.findMany({
      where: { organizationId: org, drawerSessionId, kind: { in: ['PAID_IN', 'PAID_OUT'] } },
      orderBy: { createdAt: 'asc' },
    })
  );
}

const KEY = 'drawer-key-0001';

describeIfDatabase('pharmacy drawer movement idempotency, against PostgreSQL', () => {
  // Rule sets are global and append-only, so the suite closes the ones it seeded.
  afterAll(async () => {
    const { pharmacyRegulatoryFixture, retirePharmacyRegulatoryRules } =
      await import('@/lib/test-support/pharmacy-regulatory');
    await retirePharmacyRegulatoryRules(
      (run) => withPlatformDb(run),
      [BRANCH_A, BRANCH_A2, BRANCH_B].map((id) => pharmacyRegulatoryFixture(id).rules.id)
    );
  });

  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    withPlatformDb = scoped.withPlatformDb;
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    await assertRlsEnforcingRole(withPlatformDb);
    await withPlatformDb((db) =>
      db.$executeRawUnsafe(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now() FROM unnest($1::text[]) AS id`,
        [ORG, OTHER_ORG]
      )
    );
    await withPlatformDb((db) =>
      db.organization.updateMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
        data: { currency: 'USD', timezone: 'America/Chicago' },
      })
    );
    const setup: Array<[string, string, string[]]> = [
      [ORG, ACTOR, [BRANCH_A, BRANCH_A2]],
      [OTHER_ORG, OTHER_ACTOR, [BRANCH_B]],
    ];
    for (const [org, actor, branches] of setup) {
      await withTenantDb(org, async (db) => {
        for (const id of branches)
          await db.pharmacyBranch.create({
            data: {
              id,
              organizationId: org,
              code: id,
              name: `Branch ${id}`,
              addressLine: '1 Synthetic Road',
              city: 'Lahore',
              provinceCode: 'PB',
            },
          });
        await seedDepartments(db, [org], ['LEADERSHIP']);
        await db.user.upsert({
          where: { id: actor },
          create: {
            id: actor,
            name: 'Drawer test administrator',
            email: `${actor}@example.test`,
            department: 'LEADERSHIP',
            title: 'Administrator',
            role: 'ADMIN',
          },
          update: {},
        });
        for (const capability of ['pharmacy:counter', 'pharmacy:manage'])
          await db.userPermissionOverride.create({
            data: { userId: actor, capability, effect: 'ALLOW', reason: 'X1 drawer test' },
          });
        await db.pharmacyBranchAssignment.createMany({
          data: branches.map((branchId) => ({ userId: actor, branchId })),
        });
      });
    }
    // A branch that cannot sell cannot open a drawer, so every branch here carries a licence.
    const { seedPharmacyRegulatoryProfile } =
      await import('@/lib/test-support/pharmacy-regulatory');
    for (const [org, , branches] of setup)
      for (const id of branches)
        await seedPharmacyRegulatoryProfile(
          (run) => withPlatformDb(run),
          (run) => withTenantDb(org, run),
          id
        );
    const open = async (org: string, actor: string, branchId: string) => {
      const drawer = await asAdmin(
        (c) =>
          c.openDrawer({
            branchId,
            deviceId: 'counter-1',
            businessDate,
            openingFloatMinor: 10_000,
          }),
        org,
        actor
      );
      drawers[branchId] = drawer!.id;
    };
    await open(ORG, ACTOR, BRANCH_A);
    await open(ORG, ACTOR, BRANCH_A2);
    await open(OTHER_ORG, OTHER_ACTOR, BRANCH_B);
  }, 120_000);

  const movement = (branchId: string, over: Record<string, unknown> = {}) => ({
    branchId,
    drawerSessionId: drawers[branchId]!,
    kind: 'PAID_OUT' as const,
    amountMinor: 200,
    reason: 'Courier',
    idempotencyKey: KEY,
    ...over,
  });

  it('refuses a movement without a key', async () => {
    const { idempotencyKey: _omit, ...withoutKey } = movement(BRANCH_A);
    await expect(asAdmin((c) => c.drawerMovement(withoutKey as never))).rejects.toThrow();
    expect(await movementRows(drawers[BRANCH_A]!)).toHaveLength(0);
  });

  it('a replay with the same key and payload returns the first movement and records nothing', async () => {
    const first = await asAdmin((c) => c.drawerMovement(movement(BRANCH_A)));
    const replay = await asAdmin((c) => c.drawerMovement(movement(BRANCH_A)));
    expect(replay.id).toBe(first.id);
    expect(await movementRows(drawers[BRANCH_A]!)).toHaveLength(1);
  });

  it('the same key with a different payload is IDEMPOTENCY_CONFLICT and records nothing', async () => {
    for (const over of [{ amountMinor: 300 }, { reason: 'Other' }, { kind: 'PAID_IN' }])
      await expect(
        asAdmin((c) => c.drawerMovement(movement(BRANCH_A, over)))
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'IDEMPOTENCY_CONFLICT',
      });
    expect(await movementRows(drawers[BRANCH_A]!)).toHaveLength(1);
  });

  it('two concurrent identical requests record one movement', async () => {
    const key = 'drawer-key-concurrent';
    const [a, b] = await Promise.all([
      asAdmin((c) =>
        c.drawerMovement(movement(BRANCH_A, { idempotencyKey: key, amountMinor: 700 }))
      ),
      asAdmin((c) =>
        c.drawerMovement(movement(BRANCH_A, { idempotencyKey: key, amountMinor: 700 }))
      ),
    ]);
    expect(a.id).toBe(b.id);
    const rows = await movementRows(drawers[BRANCH_A]!);
    expect(rows.filter((row) => row.idempotencyKey === key)).toHaveLength(1);
  });

  it('the same key in another branch or another organisation does not collide', async () => {
    const sameBranchOrg = await asAdmin((c) => c.drawerMovement(movement(BRANCH_A2)));
    const otherOrg = await asAdmin(
      (c) => c.drawerMovement(movement(BRANCH_B)),
      OTHER_ORG,
      OTHER_ACTOR
    );
    expect(sameBranchOrg.drawerSessionId).toBe(drawers[BRANCH_A2]);
    expect(otherOrg.drawerSessionId).toBe(drawers[BRANCH_B]);
    expect(await movementRows(drawers[BRANCH_A2]!)).toHaveLength(1);
    expect(await movementRows(drawers[BRANCH_B]!, OTHER_ORG)).toHaveLength(1);
    // The first branch's movement is untouched and still the only one under KEY.
    expect(
      (await movementRows(drawers[BRANCH_A]!)).filter((r) => r.idempotencyKey === KEY)
    ).toHaveLength(1);
  });
});
