/**
 * @vitest-environment node
 *
 * The pharmacy drawer and close procedures against a REAL migrated PostgreSQL,
 * through the real router, each call in its own tenant transaction the way each
 * HTTP request runs.
 *
 * These procedures take `branchId` from the input. A branch of another tenant is
 * invisible under forced row-level security, and the composite visibility foreign
 * key stops it being written — but neither stops a DEACTIVATED branch of the
 * caller's own organization: its open drawer could take cash movements and be
 * closed, and it could be cut a daily close. `scopeFor` refuses a branch that is
 * not an active branch of the caller's organization; the drawer mutations and
 * the cash tender reach it through `branchScopeOrForbidden`, which words it as
 * FORBIDDEN. Every one of these procedures must reach that refusal before it
 * reads or writes anything. And the close family's typed refusals (a drawer
 * still open, a second cut without a reason) must reach the caller as typed
 * errors, the way the drawer family's do.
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
const ORG = `harden_drawer_a_${suffix}`;
const OTHER_ORG = `harden_drawer_b_${suffix}`;
/** Active branch of ORG. */
const ACTIVE = `harden_branch_active_${suffix}`;
/** Branch of ORG that was deactivated while a drawer stood open on it. */
const RETIRED = `harden_branch_retired_${suffix}`;
/** Active branch of OTHER_ORG. */
const FOREIGN = `harden_branch_foreign_${suffix}`;
const UNKNOWN = `harden_branch_unknown_${suffix}`;
const ACTOR = `harden_actor_${suffix}`;
const DEVICE = 'counter-device-1';
// DEV-630: drawers and tenders book on the workspace's current business day, in its zone.
const businessDate = new Date(`${workspaceToday('America/Chicago')}T00:00:00.000Z`);
type Refusal = { code: string; message: string };
/** `scopeFor`'s refusal. */
const NOT_IN_WORKSPACE: Refusal = {
  code: 'BAD_REQUEST',
  message: 'That record is not in this workspace.',
};
/**
 * OW5: the close family decides on branch reach first, so a deactivated, foreign or unknown
 * branch (which nobody reaches) is refused with the day-close refusal, the same for all three.
 */
const DAY_CLOSE_REFUSED: Refusal = {
  code: 'FORBIDDEN',
  message: 'Day-close permission is required to reconcile and close a day.',
};
/** The same refusal, as the counter's receipt-access path words it. */
const OUTSIDE: Refusal = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
let withPlatformDb: (typeof import('@/lib/tenancy/scoped-db'))['withPlatformDb'];
let retiredDrawerId = '';

/** The pharmacy sales procedures as ORG's administrator calls them, on one request's transaction. */
async function sales(db: ScopedDb) {
  const { pharmacySalesRouter } = await import('./pharmacy-sales');
  return pharmacySalesRouter.createCaller({
    db,
    entitlements: {
      organizationId: ORG,
      enabledModules: ['pharmacy-core', 'pharmacy-counter'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: { id: ACTOR, role: 'ADMIN', status: 'ACTIVE', organizationId: ORG },
    },
    organization: { id: ORG, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

/** One request: ORG's administrator, in ORG's tenant transaction. */
function asAdmin<T>(run: (caller: Awaited<ReturnType<typeof sales>>) => Promise<T>): Promise<T> {
  return withTenantDb(ORG, async (db) => run(await sales(db)), { userId: ACTOR });
}

async function createBranch(organizationId: string, id: string) {
  await withTenantDb(organizationId, (db) =>
    db.pharmacyBranch.create({
      data: {
        id,
        organizationId,
        code: id,
        name: `Branch ${id}`,
        addressLine: '1 Synthetic Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    })
  );
}

/**
 * What the drawer and close tables hold for a branch, as one organization reads
 * them: the sales tables have no platform-admin exception, and a write ORG's
 * requests made could only carry ORG's organization id.
 */
async function rowsFor(branchId: string, organizationId = ORG) {
  const [row] = await withTenantDb(organizationId, (db) =>
    db.$queryRawUnsafe<Array<Record<string, bigint>>>(
      `SELECT (SELECT count(*) FROM pharmacy_drawer_sessions WHERE "branchId" = $1) AS drawers,
              (SELECT count(*) FROM pharmacy_drawer_movements m
                 JOIN pharmacy_drawer_sessions s ON s.id = m."drawerSessionId"
                WHERE s."branchId" = $1) AS movements,
              (SELECT count(*) FROM pharmacy_drawer_sessions
                WHERE "branchId" = $1 AND status = 'CLOSED') AS closed,
              (SELECT count(*) FROM pharmacy_daily_closes WHERE "branchId" = $1) AS closes`,
      branchId
    )
  );
  return Object.fromEntries(Object.entries(row!).map(([key, value]) => [key, Number(value)]));
}

describeIfDatabase('pharmacy drawer and close procedures, against PostgreSQL', () => {
  // Rule sets are global and append-only, so the suite closes the ones it seeded.
  afterAll(async () => {
    const { pharmacyRegulatoryFixture, retirePharmacyRegulatoryRules } =
      await import('@/lib/test-support/pharmacy-regulatory');
    await retirePharmacyRegulatoryRules(
      (run) => withPlatformDb(run),
      [ACTIVE, RETIRED].map((id) => pharmacyRegulatoryFixture(id).rules.id)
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
    // A workspace zone other than the default, the runner's and Asia/Karachi.
    await withPlatformDb((db) =>
      db.organization.update({
        where: { id: ORG },
        data: { currency: 'USD', timezone: 'America/Chicago' },
      })
    );
    await createBranch(ORG, ACTIVE);
    await createBranch(ORG, RETIRED);
    await createBranch(OTHER_ORG, FOREIGN);
    // A branch that cannot sell cannot open a drawer, so the active branch carries a licence.
    const { seedPharmacyRegulatoryProfile } =
      await import('@/lib/test-support/pharmacy-regulatory');
    for (const branchId of [ACTIVE, RETIRED])
      await seedPharmacyRegulatoryProfile(
        (run) => withPlatformDb(run),
        (run) => withTenantDb(ORG, run),
        branchId
      );
    await withTenantDb(ORG, async (db) => {
      await seedDepartments(db, [ORG], ['LEADERSHIP']);
      // The drawers need a counter grant and an assignment (DEV-279). The administrator
      // stays role-less and gets pharmacy:counter as a user
      // override. Upsert, so this also works when an earlier step created the row.
      await db.user.upsert({
        where: { id: ACTOR },
        create: {
          id: ACTOR,
          name: 'Drawer test administrator',
          email: `${ACTOR}@example.test`,
          department: 'LEADERSHIP',
          title: 'Administrator',
          role: 'ADMIN',
        },
        update: {},
      });
      await db.userPermissionOverride.create({
        data: {
          userId: ACTOR,
          capability: 'pharmacy:counter',
          effect: 'ALLOW',
          reason: 'DEV-279 drawer test',
        },
      });
      // DEV-31: floats, cash movements and drawer close are manager or owner actions.
      await db.userPermissionOverride.create({
        data: {
          userId: ACTOR,
          capability: 'pharmacy:manage',
          effect: 'ALLOW',
          reason: 'DEV-31 drawer test',
        },
      });
      await db.pharmacyBranchAssignment.createMany({
        data: [
          { userId: ACTOR, branchId: ACTIVE },
          { userId: ACTOR, branchId: RETIRED },
        ],
      });
    });
    // A drawer opened while the branch traded, then the branch was deactivated.
    const drawer = await asAdmin((c) =>
      c.openDrawer({ branchId: RETIRED, deviceId: DEVICE, businessDate, openingFloatMinor: 500 })
    );
    retiredDrawerId = drawer!.id;
    await withTenantDb(ORG, (db) =>
      db.pharmacyBranch.update({ where: { id: RETIRED }, data: { active: false } })
    );
  }, 120_000);

  it('DEV-1041: only a live owner may change this branch’s starting sale unit', async () => {
    const other = `counter_other_${suffix}`;
    await createBranch(ORG, other);
    const change = () =>
      asAdmin((c) =>
        c.saveCounterDefaultSaleUnit({ branchId: ACTIVE, previous: 'UNIT', unit: 'PACK' })
      );
    const paymentPolicy = () =>
      asAdmin((c) =>
        c.saveCounterPaymentDetails({ branchId: ACTIVE, previous: false, required: true })
      );
    await expect(paymentPolicy()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The fixture administrator can manage drawers but has no owner grant.
    await expect(change()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const permission = await withTenantDb(ORG, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: ACTOR,
          capability: '*',
          effect: 'ALLOW',
          reason: 'Disposable owner setting fixture',
        },
      })
    );
    try {
      await expect(paymentPolicy()).resolves.toEqual({ required: true });
      await expect(paymentPolicy()).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(change()).resolves.toEqual({ unit: 'PACK' });
      await expect(change()).rejects.toMatchObject({ code: 'CONFLICT' });
      const { branches } = await asAdmin((c) => c.counterBranches());
      expect(branches.find((b) => b.id === ACTIVE)?.requirePaymentDetails).toBe(true);
      expect(branches.find((b) => b.id === other)?.requirePaymentDetails).toBe(false);
      expect(branches.find((b) => b.id === ACTIVE)?.counterDefaultSaleUnit).toBe('PACK');
      expect(branches.find((b) => b.id === other)?.counterDefaultSaleUnit).toBe('UNIT');
    } finally {
      await withTenantDb(ORG, (db) =>
        db.userPermissionOverride.delete({ where: { id: permission.id } })
      );
    }
  });

  const procedures = (branchId: string, drawerSessionId: string) =>
    [
      ['drawerStatus', (c) => c.drawerStatus({ branchId, deviceId: DEVICE }), NOT_IN_WORKSPACE],
      [
        'openDrawer',
        (c) =>
          c.openDrawer({
            branchId,
            deviceId: 'counter-device-2',
            businessDate,
            openingFloatMinor: 0,
          }),
        OUTSIDE,
      ],
      [
        'drawerMovement',
        (c) =>
          c.drawerMovement({
            idempotencyKey: 'test-key-drawer-close-01',
            branchId,
            drawerSessionId,
            kind: 'PAID_OUT',
            amountMinor: 200,
            reason: 'Courier',
          }),
        OUTSIDE,
      ],
      [
        'closeDrawer',
        (c) => c.closeDrawer({ branchId, drawerSessionId, countedCashMinor: 500 }),
        OUTSIDE,
      ],
      ['dailyClose', (c) => c.dailyClose({ branchId, businessDate }), DAY_CLOSE_REFUSED],
      ['closePreview', (c) => c.closePreview({ branchId, businessDate }), DAY_CLOSE_REFUSED],
      [
        'closeDay',
        (c) =>
          c.closeDay({
            branchId,
            businessDate,
            sourceHash: 'a'.repeat(64),
            counts: [{ drawerSessionId, countedCashMinor: 500 }],
            varianceNote: 'Counted',
          }),
        DAY_CLOSE_REFUSED,
      ],
      // The tender and the refund move cash through the same drawer.
      [
        'tender',
        (c) =>
          c.tender({
            branchId,
            saleId: `harden_sale_${suffix}`,
            deviceId: DEVICE,
            businessDate,
            type: 'CASH',
            amountMinor: 500,
            cashReceivedMinor: 500,
            idempotencyKey: `tender-${branchId}`,
          }),
        OUTSIDE,
      ],
      [
        'refundTender',
        (c) =>
          c.refundTender({
            branchId,
            originalTenderId: `harden_tender_${suffix}`,
            deviceId: DEVICE,
            businessDate,
            amountMinor: 500,
            reason: 'Returned medicine',
            idempotencyKey: `refund-${branchId}`,
            managerPin: '1234',
          }),
        OUTSIDE,
      ],
    ] as Array<[string, (c: Awaited<ReturnType<typeof sales>>) => Promise<unknown>, Refusal]>;

  it('refuses every drawer, close and cash procedure on a deactivated branch of the organization, writing nothing', async () => {
    const before = await rowsFor(RETIRED);
    expect(before).toEqual({ drawers: 1, movements: 1, closed: 0, closes: 0 });
    for (const [name, run, refusal] of procedures(RETIRED, retiredDrawerId)) {
      await expect(asAdmin(run), name).rejects.toMatchObject(refusal);
    }
    // The open drawer took no movement, was not closed, and no day was cut.
    expect(await rowsFor(RETIRED)).toEqual(before);
  });

  it('refuses another tenant’s branch and an unknown one the same way', async () => {
    for (const branchId of [FOREIGN, UNKNOWN]) {
      for (const [name, run, refusal] of procedures(branchId, retiredDrawerId)) {
        await expect(asAdmin(run), `${name} on ${branchId}`).rejects.toMatchObject(refusal);
      }
      expect(await rowsFor(branchId)).toEqual({ drawers: 0, movements: 0, closed: 0, closes: 0 });
    }
    // The other tenant's branch is untouched, as that tenant sees it.
    expect(await rowsFor(FOREIGN, OTHER_ORG)).toEqual({
      drawers: 0,
      movements: 0,
      closed: 0,
      closes: 0,
    });
  });

  it('serves the drawer family on an active branch of the organization', async () => {
    const drawer = await asAdmin((c) =>
      c.openDrawer({ branchId: ACTIVE, deviceId: DEVICE, businessDate, openingFloatMinor: 1000 })
    );
    await expect(
      asAdmin((c) => c.drawerStatus({ branchId: ACTIVE, deviceId: DEVICE }))
    ).resolves.toMatchObject({ openDrawer: { id: drawer!.id, openingFloatMinor: 1000 } });
    await asAdmin((c) =>
      c.drawerMovement({
        idempotencyKey: 'test-key-drawer-close-02',
        branchId: ACTIVE,
        drawerSessionId: drawer!.id,
        kind: 'PAID_IN',
        amountMinor: 250,
        reason: 'Float top-up',
      })
    );
    await expect(
      asAdmin((c) =>
        c.closeDrawer({ branchId: ACTIVE, drawerSessionId: drawer!.id, countedCashMinor: 1250 })
      )
    ).resolves.toMatchObject({ expectedCashMinor: 1250, varianceMinor: 0 });
    // The close read, like the branch list before it, carries the workspace's zone.
    await expect(
      asAdmin((c) => c.closePreview({ branchId: ACTIVE, businessDate }))
    ).resolves.toMatchObject({
      branchName: `Branch ${ACTIVE}`,
      close: null,
      timezone: 'America/Chicago',
    });
    await expect(asAdmin((c) => c.counterBranches())).resolves.toMatchObject({
      currency: 'USD',
      timezone: 'America/Chicago',
    });
    expect(await rowsFor(ACTIVE)).toEqual({ drawers: 1, movements: 3, closed: 1, closes: 0 });
  });

  it('answers the daily close’s typed refusals as typed errors, not as a 500', async () => {
    // The business day on the active branch, with a fresh drawer still open (the
    // earlier one is counted and closed). DEV-630: only today takes a new drawer.
    const day = businessDate;
    const drawer = await asAdmin((c) =>
      c.openDrawer({ branchId: ACTIVE, deviceId: DEVICE, businessDate: day, openingFloatMinor: 0 })
    );
    await expect(
      asAdmin((c) => c.dailyClose({ branchId: ACTIVE, businessDate: day }))
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'OPEN_DRAWER' });
    expect(await rowsFor(ACTIVE)).toMatchObject({ closes: 0 });

    // Counted and closed, the day is cut once; cutting it again needs a reason.
    await asAdmin((c) =>
      c.closeDrawer({ branchId: ACTIVE, drawerSessionId: drawer!.id, countedCashMinor: 0 })
    );
    await expect(
      asAdmin((c) => c.dailyClose({ branchId: ACTIVE, businessDate: day }))
    ).resolves.toMatchObject({ branchId: ACTIVE, sequence: 1 });
    await expect(
      asAdmin((c) => c.dailyClose({ branchId: ACTIVE, businessDate: day }))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'REOPEN_REASON_REQUIRED' });
    expect(await rowsFor(ACTIVE)).toMatchObject({ closes: 1 });
  });

  it('hands the screens UTC for a stored zone Intl refuses, never the value itself', async () => {
    // The workspace profile saved free text before it checked the zone.
    await withPlatformDb((db) =>
      db.organization.update({ where: { id: ORG }, data: { timezone: 'PKT' } })
    );
    try {
      await expect(
        asAdmin((c) => c.closePreview({ branchId: ACTIVE, businessDate }))
      ).resolves.toMatchObject({ timezone: 'UTC' });
      await expect(asAdmin((c) => c.counterBranches())).resolves.toMatchObject({
        timezone: 'UTC',
      });
    } finally {
      await withPlatformDb((db) =>
        db.organization.update({ where: { id: ORG }, data: { timezone: 'America/Chicago' } })
      );
    }
  });

  it('does not let an authorized branch move or close another branch’s drawer (DEV-279)', async () => {
    // The caller is cleared for ACTIVE, but names the drawer still open on RETIRED.
    const before = await rowsFor(RETIRED);
    await expect(
      asAdmin((c) =>
        c.drawerMovement({
          idempotencyKey: 'test-key-drawer-close-03',
          branchId: ACTIVE,
          drawerSessionId: retiredDrawerId,
          kind: 'PAID_OUT',
          amountMinor: 100,
          reason: 'Cross-branch attempt',
        })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'DRAWER_NOT_OPEN' });
    await expect(
      asAdmin((c) =>
        c.closeDrawer({ branchId: ACTIVE, drawerSessionId: retiredDrawerId, countedCashMinor: 0 })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'DRAWER_NOT_OPEN' });
    expect(await rowsFor(RETIRED)).toEqual(before);
  });
  it.each(['+010000-01-01', '+010001-01-01', '0000-01-01', '-000001-01-01', '9999-12-31'])(
    'refuses unsupported or future date %s without committing a close',
    async (date) => {
      const before = await rowsFor(ACTIVE);
      const input = { branchId: ACTIVE, businessDate: new Date(`${date}T00:00:00.000Z`) };
      const { computePharmacyClose } = await import('@/lib/pharmacy/settlement');
      // An otherwise valid empty-day hash: without date validation, closeDay
      // and dailyClose could both commit these dates before any trading.
      const { sourceHash } = computePharmacyClose({
        sales: [],
        refunds: [],
        drawers: [],
        tenders: [],
      });
      await expect(asAdmin((c) => c.closePreview(input))).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(asAdmin((c) => c.dailyClose(input))).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(
        asAdmin((c) => c.closeDay({ ...input, sourceHash, counts: [], varianceNote: '' }))
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await rowsFor(ACTIVE)).toEqual(before);
    }
  );
});
