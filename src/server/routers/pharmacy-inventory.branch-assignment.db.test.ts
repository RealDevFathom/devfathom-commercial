/**
 * DEV-211 / DEV-660 — inventory branch access against PostgreSQL as a NOSUPERUSER
 * NOBYPASSRLS role, through the tenant-scoped client. The router unit tests pin
 * the query shapes; this proves their meaning on real rows.
 *
 * Rule (OW3): an active assignment to an active branch of the tenant, or a user who
 * reaches every active branch (the owner, or a holder of the personal
 * `pharmacy:all-branches` grant), which is audited. Role ADMIN alone is not enough.
 * Refused: an inactive or sibling-only assignment, a mere ADMIN without an
 * assignment, a deactivated or demoted ADMIN still holding an ADMIN session,
 * another tenant's ADMIN, a `*`-role non-admin, an inactive branch and another
 * tenant's branch. The exception needs the canonical pharmacy:inventory capability, so an
 * ADMIN with an explicit DENY or no inventory grant is refused everywhere, reads
 * included, and each use writes a persisted audit row. Skipped unless
 * TEST_DATABASE_URL names that role on a migrated disposable database.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const ids = {
  orgA: `org_invasg_a_${suffix}`,
  orgB: `org_invasg_b_${suffix}`,
  branchA: `br_invasg_a_${suffix}`,
  branchB: `br_invasg_b_${suffix}`,
  closedBranch: `br_invasg_c_${suffix}`,
  branchOther: `br_invasg_o_${suffix}`,
  roleA: `role_invasg_a_${suffix}`,
  roleB: `role_invasg_b_${suffix}`,
  roleOwner: `role_invasg_own_${suffix}`,
  roleWildcard: `role_invasg_all_${suffix}`,
  ownerRoleHolder: `user_invasg_own_${suffix}`,
  owner: `user_invasg_ownadm_${suffix}`,
  wildcardEmployee: `user_invasg_all_${suffix}`,
  inactiveAdmin: `user_invasg_iadm_${suffix}`,
  demotedAdmin: `user_invasg_dadm_${suffix}`,
  deniedAdmin: `user_invasg_xadm_${suffix}`,
  bareAdmin: `user_invasg_badm_${suffix}`,
  roleBare: `role_invasg_bare_${suffix}`,
  outsiderAdmin: `user_invasg_oadm_${suffix}`,
  assigned: `user_invasg_ok_${suffix}`,
  inactive: `user_invasg_off_${suffix}`,
  sibling: `user_invasg_sib_${suffix}`,
  closed: `user_invasg_cls_${suffix}`,
  admin: `user_invasg_adm_${suffix}`,
  holder: `user_invasg_hold_${suffix}`,
  outsider: `user_invasg_out_${suffix}`,
};

type Person = { id: string; role: 'ADMIN' | 'EMPLOYEE'; organizationId: string };
type InventoryCaller = ReturnType<
  (typeof import('./pharmacy-inventory'))['pharmacyInventoryRouter']['createCaller']
>;

// One refusal for a branch the caller may not reach and one the workspace does not have.
const OUTSIDE_SCOPE = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
const NOT_IN_WORKSPACE = OUTSIDE_SCOPE;

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let inventory: typeof import('./pharmacy-inventory');
let disconnect: (() => Promise<void>) | null = null;

function context(db: unknown, tenantId: string, user: Person) {
  return {
    db,
    entitlements: {
      organizationId: tenantId,
      enabledModules: ['pharmacy-inventory'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: user.id,
        role: user.role,
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: user.organizationId,
      },
    },
    organization: { id: tenantId, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never;
}

async function act<T>(
  user: Person,
  run: (api: InventoryCaller, ctx: never) => Promise<T>
): Promise<T> {
  return withTenantDb(
    user.organizationId,
    (db) => {
      const ctx = context(db, user.organizationId, user);
      return run(inventory.pharmacyInventoryRouter.createCaller(ctx) as InventoryCaller, ctx);
    },
    { timeout: 60_000 }
  );
}

/** All 18 assignment-checked procedures, as one caller would reach them. */
function gatedCalls(
  api: InventoryCaller,
  branchId: string,
  locationCode = 'X'
): Array<[string, () => Promise<unknown>]> {
  const key = `${branchId}-${suffix}`;
  return [
    [
      'createLocation',
      () => api.createLocation({ branchId, code: locationCode, name: 'X', kind: 'STORE' }),
    ],
    [
      'receiveLot',
      () =>
        api.receiveLot({
          branchId,
          manufacturingBatchId: 'missing',
          packLevelId: 'missing',
          stockLocationId: 'missing',
          unitsPerPack: 10,
          supplierName: 'Distributor',
          supplierInvoiceRef: 'INV-1',
          unitCostMinor: 100,
          printedMrpMinor: 200,
          printedExpiry: new Date('2027-06-15T00:00:00.000Z'),
          expiryPrecision: 'DAY',
          quantityUnits: 1,
          idempotencyKey: `receive-${key}`,
        }),
    ],
    [
      'createCount',
      () =>
        api.createCount({
          branchId,
          varianceThreshold: 0,
          readings: [
            {
              inventoryLotId: 'missing',
              stockLocationId: 'missing',
              countedSealedPacks: 0,
              countedLooseUnits: 0,
            },
          ],
        }),
    ],
    [
      'writeOff',
      () =>
        api.writeOff({
          branchId,
          inventoryLotId: 'missing',
          stockLocationId: 'missing',
          units: 1,
          witnessId: 'missing',
          witnessPin: '2468',
          reason: 'Damaged',
          evidenceRef: 'photo',
          idempotencyKey: `write-off-${key}`,
        }),
    ],
    ['nearExpiryBoard', () => api.nearExpiryBoard({ branchId })],
    ['onHand', () => api.onHand({ branchId, medicineId: 'missing' })],
    ['temperatureZoneStatuses', () => api.temperatureZoneStatuses({ branchId })],
    ['expiryBoardLots', () => api.expiryBoardLots({ branchId, withinDays: 90 })],
    ['stockSignalDashboard', () => api.stockSignalDashboard({ branchId })],
    ['stockSignalDigest', () => api.stockSignalDigest({ branchId, ownerUserId: 'missing' })],
    ['transferBoard', () => api.transferBoard({ branchId })],
    [
      'allocateForSale',
      () =>
        api.allocateForSale({
          branchId,
          medicineId: 'missing',
          requiredUnits: 1,
          idempotencyKeyPrefix: `sale-${key}`,
        }),
    ],
    [
      'transfer',
      () =>
        api.transfer({
          branchId,
          inventoryLotId: 'missing',
          fromStockLocationId: 'missing-from',
          toStockLocationId: 'missing-to',
          units: 1,
          idempotencyKeyPrefix: `move-${key}`,
        }),
    ],
    [
      'allocateTransfer',
      () =>
        api.allocateTransfer({
          branchId,
          toBranchId: ids.branchB === branchId ? ids.branchA : ids.branchB,
          lines: [
            {
              sourceLotId: 'missing',
              sourceStockLocationId: 'missing',
              destinationStockLocationId: 'missing',
              quantityUnits: 1,
            },
          ],
        }),
    ],
    ['approveTransfer', () => api.approveTransfer({ branchId, transferId: 'missing' })],
    [
      'dispatchTransfer',
      () =>
        api.dispatchTransfer({ branchId, transferId: 'missing', idempotencyKeyPrefix: `d-${key}` }),
    ],
    [
      'receiveTransferLine',
      () =>
        api.receiveTransferLine({
          branchId,
          transferId: 'missing',
          lineId: 'missing',
          receivedUnits: 1,
          idempotencyKeyPrefix: `r-${key}`,
        }),
    ],
    [
      'receiveTransferWithVariance',
      () =>
        api.receiveTransferWithVariance({
          branchId,
          transferId: 'missing',
          lines: [{ lineId: 'missing', receivedUnits: 1 }],
          idempotencyKeyPrefix: `v-${key}`,
        }),
    ],
  ];
}

/** Every one of the 18 must refuse with exactly this error before touching stock. */
async function expectRefusedEverywhere(api: InventoryCaller, branchId: string, refusal: object) {
  const calls = gatedCalls(api, branchId);
  expect(calls).toHaveLength(18);
  for (const [name, call] of calls) {
    const outcome = await call().then(
      () => ({ name, resolved: true }),
      (error: unknown) => ({ name, error })
    );
    expect(outcome, name).toMatchObject({ name, error: refusal });
  }
}

const CAPABILITY_REFUSAL = {
  code: 'FORBIDDEN',
  message: 'You do not have permission for this action.',
};
const READS = new Set([
  'nearExpiryBoard',
  'onHand',
  'temperatureZoneStatuses',
  'expiryBoardLots',
  'stockSignalDashboard',
  'stockSignalDigest',
  'transferBoard',
]);
/**
 * The branch stock reads carry no capability of their own, so they refuse at the branch rule
 * with the one NOT_FOUND refusal. transferBoard sits behind pharmacy:inventory (PR #994), and so
 * do the stock reads of the inventory page (J23): a caller without that capability is refused at
 * the capability check instead.
 */
const CAPABILITY_GATED_READS = new Set([
  'transferBoard',
  'nearExpiryBoard',
  'inventoryLotPage',
  'expiryBoardLots',
  'temperatureZoneStatuses',
]);
/** The exact refusal of one procedure for a caller who holds no inventory capability. */
const refusalWithoutCapability = (name: string) =>
  READS.has(name) && !CAPABILITY_GATED_READS.has(name) ? OUTSIDE_SCOPE : CAPABILITY_REFUSAL;

/** What each procedure answers once admitted, for the placeholder ids the calls carry. */
const ADMITTED_OUTCOME: Record<string, string | null> = {
  allocateForSale: 'INSUFFICIENT_STOCK',
  allocateTransfer: 'BRANCH_TRANSFERS_DISABLED',
  approveTransfer: 'CROSS_BRANCH_REFERENCE',
  createCount: 'CROSS_BRANCH_REFERENCE',
  createLocation: null,
  dispatchTransfer: 'INVALID_STATE',
  expiryBoardLots: null,
  nearExpiryBoard: null,
  onHand: null,
  receiveLot: 'Pack level is outside this workspace.',
  receiveTransferLine: 'CROSS_BRANCH_REFERENCE',
  receiveTransferWithVariance: 'CROSS_BRANCH_REFERENCE',
  stockSignalDashboard: null,
  // Past the branch rule; the digest's own owner-or-ADMIN session rule answers (these actors are not role ADMIN).
  stockSignalDigest: 'Only the owner of this digest or an administrator can read it.',
  temperatureZoneStatuses: null,
  transfer: 'NOT_FOUND',
  transferBoard: null,
  writeOff: 'COAUTH_REQUIRED',
};

/** Every one of the 18 gets past the branch rule: whatever follows is not a scope refusal. */
async function expectAdmittedEverywhere(
  api: InventoryCaller,
  branchId: string,
  locationCode?: string,
  roleAdmin = false
) {
  const calls = gatedCalls(api, branchId, locationCode);
  expect(calls).toHaveLength(18);
  for (const [name, call] of calls) {
    const message = await call().then(
      () => null,
      (error: { message?: string }) => error.message ?? null
    );
    // Past the branch rule: each call answers its own domain outcome (null: it succeeded), never
    // the branch refusal, and the callers also assert the persisted exception audit row.
    // The digest's own session rule admits a role ADMIN (the owner) and refuses the holder.
    const expected = name === 'stockSignalDigest' && roleAdmin ? null : ADMITTED_OUTCOME[name];
    expect({ name, message }).toEqual({ name, message: expected });
  }
}

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { db } = await import('@/lib/db');
  inventory = await import('./pharmacy-inventory');
  withTenantDb = scoped.withTenantDb;
  withPlatformDb = scoped.withPlatformDb;
  disconnect = () => db.$disconnect();

  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });

  await withPlatformDb(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Assignment A', 'Assignment A', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()),
              ($2, $2, 'Assignment B', 'Assignment B', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.orgA,
      ids.orgB
    );
  });

  const address = { addressLine: '1 Road', city: 'Lahore', provinceCode: 'PB' };
  await withTenantDb(ids.orgA, async (tx) => {
    await seedDepartments(tx, [ids.orgA], ['LEADERSHIP']);
    await tx.pharmacyBranch.createMany({
      data: [
        { id: ids.branchA, code: 'A', name: 'Branch A', ...address },
        { id: ids.branchB, code: 'B', name: 'Branch B', ...address },
        { id: ids.closedBranch, code: 'C', name: 'Closed', active: false, ...address },
      ],
    });
    await tx.organizationRole.create({
      data: {
        id: ids.roleA,
        key: `inventory-${suffix}`,
        name: 'Inventory',
        permissions: { create: [{ capability: 'pharmacy:inventory', effect: 'ALLOW' }] },
      },
    });
    // The system Owner template a tenant administrator can hand to any member,
    // and the provisioning-style administrator role with `*`.
    await tx.organizationRole.create({
      data: {
        id: ids.roleOwner,
        key: 'owner',
        name: 'Owner',
        isSystem: true,
        permissions: { create: [{ capability: 'pharmacy:*', effect: 'ALLOW' }] },
      },
    });
    await tx.organizationRole.create({
      data: {
        id: ids.roleWildcard,
        key: 'admin',
        name: 'Organization administrator',
        isSystem: true,
        permissions: { create: [{ capability: '*', effect: 'ALLOW' }] },
      },
    });
    await tx.organizationRole.create({
      data: {
        id: ids.roleBare,
        key: `reports-${suffix}`,
        name: 'Reports only',
        permissions: { create: [{ capability: 'reports:operational', effect: 'ALLOW' }] },
      },
    });
    const people = [
      { id: ids.assigned, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.inactive, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.sibling, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.closed, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.admin, role: 'ADMIN' as const, roleId: ids.roleA },
      // A non-owner holding the personal all-branches grant (OW3).
      { id: ids.holder, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.ownerRoleHolder, role: 'EMPLOYEE' as const, roleId: ids.roleOwner },
      // The owner proper: role ADMIN holding the system Owner role (OW3).
      { id: ids.owner, role: 'ADMIN' as const, roleId: ids.roleOwner },
      { id: ids.wildcardEmployee, role: 'EMPLOYEE' as const, roleId: ids.roleWildcard },
      {
        id: ids.inactiveAdmin,
        role: 'ADMIN' as const,
        roleId: ids.roleA,
        status: 'INACTIVE' as const,
      },
      // The record says EMPLOYEE; the test session will still claim ADMIN.
      { id: ids.demotedAdmin, role: 'EMPLOYEE' as const, roleId: ids.roleA },
      { id: ids.deniedAdmin, role: 'ADMIN' as const, roleId: ids.roleA },
      // ADMIN with a role that grants nothing in inventory.
      { id: ids.bareAdmin, role: 'ADMIN' as const, roleId: ids.roleBare },
    ];
    for (const person of people) {
      await tx.user.create({
        data: {
          id: person.id,
          name: person.id,
          email: `${person.id}@example.test`,
          department: 'LEADERSHIP',
          title: 'Inventory',
          role: person.role,
          status: person.status ?? 'ACTIVE',
          organizationRoleId: person.roleId,
        },
      });
    }
    await tx.userPermissionOverride.create({
      data: {
        userId: ids.deniedAdmin,
        capability: 'pharmacy:inventory',
        effect: 'DENY',
        reason: 'DEV-660 explicit deny regression',
      },
    });
    await tx.userPermissionOverride.create({
      data: {
        userId: ids.holder,
        capability: 'pharmacy:all-branches',
        effect: 'ALLOW',
        reason: 'OW3 personal all-branches grant',
      },
    });
    await tx.pharmacyBranchAssignment.createMany({
      data: [
        { userId: ids.assigned, branchId: ids.branchA },
        { userId: ids.inactive, branchId: ids.branchA, active: false },
        { userId: ids.sibling, branchId: ids.branchB },
        { userId: ids.closed, branchId: ids.closedBranch },
      ],
    });
  });

  await withTenantDb(ids.orgB, async (tx) => {
    await seedDepartments(tx, [ids.orgB], ['LEADERSHIP']);
    await tx.pharmacyBranch.create({
      data: { id: ids.branchOther, code: 'O', name: 'Other tenant', ...address },
    });
    await tx.organizationRole.create({
      data: {
        id: ids.roleB,
        key: `inventory-${suffix}`,
        name: 'Inventory',
        permissions: { create: [{ capability: 'pharmacy:inventory', effect: 'ALLOW' }] },
      },
    });
    await tx.user.create({
      data: {
        id: ids.outsider,
        name: 'Outsider',
        email: `${ids.outsider}@example.test`,
        department: 'LEADERSHIP',
        title: 'Inventory',
        organizationRoleId: ids.roleB,
      },
    });
    await tx.pharmacyBranchAssignment.create({
      data: { userId: ids.outsider, branchId: ids.branchOther },
    });
    await tx.user.create({
      data: {
        id: ids.outsiderAdmin,
        name: 'Outsider admin',
        email: `${ids.outsiderAdmin}@example.test`,
        department: 'LEADERSHIP',
        title: 'Administrator',
        role: 'ADMIN',
        organizationRoleId: ids.roleB,
      },
    });
  });
});

afterAll(async () => {
  await disconnect?.();
});

const person = (id: string, role: Person['role'] = 'EMPLOYEE'): Person => ({
  id,
  role,
  organizationId: ids.orgA,
});

describeIfDatabase('inventory branch assignment against Postgres', () => {
  it('admits an active assignment to the branch and only that branch', async () => {
    await act(person(ids.assigned), async (api, ctx) => {
      await expect(api.transferBoard({ branchId: ids.branchA })).resolves.toEqual([]);
      await expect(api.nearExpiryBoard({ branchId: ids.branchA })).resolves.toBeDefined();
      // Admitted, so the refusal is now the ledger's own: no such transfer here.
      await expect(
        api.approveTransfer({ branchId: ids.branchA, transferId: 'missing' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'CROSS_BRANCH_REFERENCE' });
      await expectRefusedEverywhere(api, ids.branchB, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(
        new Set([ids.branchA])
      );
    });
  });

  it('refuses an inactive assignment', async () => {
    await act(person(ids.inactive), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it('refuses an assignment that belongs to a sibling branch', async () => {
    await act(person(ids.sibling), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(
        new Set([ids.branchB])
      );
    });
  });

  it('refuses a branch that is absent exactly as a branch the caller is not assigned to', async () => {
    await act(person(ids.sibling), async (api) => {
      const refusals = async (branchId: string) =>
        Promise.all(
          gatedCalls(api, branchId).map(async ([name, call]) => {
            const outcome = await call().then(
              () => ({ name, admitted: true }),
              (error: { code?: string; message?: string }) => ({
                name,
                code: error.code,
                message: error.message,
              })
            );
            return outcome;
          })
        );
      const absent = await refusals(`br_invasg_absent_${suffix}`);
      const outOfBranch = await refusals(ids.branchA);
      expect(absent).toHaveLength(18);
      for (const outcome of absent)
        expect(outcome).toEqual({ name: outcome.name, ...OUTSIDE_SCOPE });
      expect(outOfBranch).toEqual(absent);
    });
  });

  it('refuses a mere tenant ADMIN at a branch they are not assigned to, and audits nothing', async () => {
    await act(person(ids.admin, 'ADMIN'), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expectRefusedEverywhere(api, ids.branchB, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
    await withTenantDb(ids.orgA, async (tx) => {
      await expect(
        tx.auditLog.count({
          where: { actorId: ids.admin, action: inventory.ADMIN_BRANCH_EXCEPTION_ACTION },
        })
      ).resolves.toBe(0);
    });
  });

  // The owner (system `owner` role) and a non-owner with the personal all-branches grant.
  const REACHES_ALL = [
    ['the owner', 'owner'],
    ['a holder of the personal all-branches grant', 'holder'],
  ] as const;

  it.each(REACHES_ALL)('admits %s to every active branch, and audits it', async (_label, key) => {
    const actorId = ids[key];
    await act(person(actorId, key === 'owner' ? 'ADMIN' : undefined), async (api, ctx) => {
      await expectAdmittedEverywhere(api, ids.branchA, key, key === 'owner');
      await expectAdmittedEverywhere(api, ids.branchB, key, key === 'owner');
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(
        new Set([ids.branchA, ids.branchB])
      );
    });
    // One persisted audit row per use: all 18 procedures, at each branch.
    await withTenantDb(ids.orgA, async (tx) => {
      for (const branchId of [ids.branchA, ids.branchB]) {
        const rows = await tx.auditLog.findMany({
          where: {
            actorId,
            action: inventory.ADMIN_BRANCH_EXCEPTION_ACTION,
            targetType: 'PharmacyBranch',
            targetId: branchId,
          },
          select: { metadata: true, source: true, outcome: true },
        });
        expect(rows).toHaveLength(18);
        for (const row of rows) {
          expect(row).toMatchObject({
            source: 'TRPC',
            outcome: 'SUCCESS',
            metadata: {
              branchId,
              reason: 'tenant-admin-inventory-access-without-branch-assignment',
            },
          });
        }
      }
    });
  });

  it("keeps the exception's audit row when the request transaction rolls back", async () => {
    // /api/trpc runs a whole batch in one transaction and rolls it back when any
    // call fails, which also undoes the in-transaction row. The after-transaction
    // re-insert (same id, skipDuplicates) must leave exactly one row behind.
    const count = () =>
      withTenantDb(ids.orgA, (tx) =>
        tx.auditLog.count({
          where: {
            actorId: ids.holder,
            action: inventory.ADMIN_BRANCH_EXCEPTION_ACTION,
            targetId: ids.branchB,
          },
        })
      );
    const before = await count();

    await expect(
      withTenantDb(
        ids.orgA,
        async (tx) => {
          const ctx = context(tx, ids.orgA, person(ids.holder));
          const api = inventory.pharmacyInventoryRouter.createCaller(ctx) as InventoryCaller;
          await expect(api.transferBoard({ branchId: ids.branchB })).resolves.toEqual([]);
          throw new Error('abort the request transaction');
        },
        { timeout: 60_000 }
      )
    ).rejects.toThrow('abort the request transaction');

    await expect.poll(count, { timeout: 5_000, interval: 100 }).toBe(before + 1);
  });

  it("still refuses a branch-reaching person an inactive branch and another tenant's branch", async () => {
    await act(person(ids.holder), async (api) => {
      await expectRefusedEverywhere(api, ids.closedBranch, NOT_IN_WORKSPACE);
      await expectRefusedEverywhere(api, ids.branchOther, NOT_IN_WORKSPACE);
    });
  });

  it('refuses a deactivated ADMIN whose session still says ACTIVE ADMIN', async () => {
    await act(person(ids.inactiveAdmin, 'ADMIN'), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it('refuses a demoted user whose session still claims ADMIN', async () => {
    await act(person(ids.demotedAdmin, 'ADMIN'), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it("refuses another tenant's ADMIN presented as this tenant's", async () => {
    await act(person(ids.outsiderAdmin, 'ADMIN'), async (api, ctx) => {
      // RLS hides the foreign user row, so capability-gated procedures refuse at
      // the capability check and the capability-free reads at the branch rule.
      for (const [name, call] of gatedCalls(api, ids.branchA)) {
        const outcome = await call().then(
          () => ({ name, admitted: true }),
          (error: { code?: string; message?: string }) => ({
            name,
            code: error.code,
            message: error.message,
          })
        );
        expect(outcome).toEqual({ name, ...refusalWithoutCapability(name) });
      }
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it('refuses a non-admin holding the system Owner role template without an assignment', async () => {
    // A role label is not the ADMIN role.
    await act(person(ids.ownerRoleHolder), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it('refuses a non-admin whose role grants * without an assignment', async () => {
    await act(person(ids.wildcardEmployee), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.branchA, OUTSIDE_SCOPE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it.each([
    ['an explicit inventory DENY', 'deniedAdmin'],
    ['no inventory grant', 'bareAdmin'],
  ] as const)('gives no exception to an ADMIN with %s, reads included', async (_label, key) => {
    await act(person(ids[key], 'ADMIN'), async (api, ctx) => {
      for (const [name, call] of gatedCalls(api, ids.branchA)) {
        const outcome = await call().then(
          () => ({ name, admitted: true }),
          (error: { code?: string; message?: string }) => ({
            name,
            code: error.code,
            message: error.message,
          })
        );
        // The capability-gated procedures refuse at the capability check; the reads,
        // which carry no capability of their own, refuse at the branch rule.
        expect(outcome).toEqual({ name, ...refusalWithoutCapability(name) });
      }
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it('refuses an inactive branch even with an assignment to it', async () => {
    await act(person(ids.closed), async (api, ctx) => {
      await expectRefusedEverywhere(api, ids.closedBranch, NOT_IN_WORKSPACE);
      await expect(inventory.admittedInventoryBranchIds(ctx)).resolves.toEqual(new Set());
    });
  });

  it("never resolves another tenant's branch, whatever that tenant's assignments say", async () => {
    await act(person(ids.assigned), async (api) => {
      await expectRefusedEverywhere(api, ids.branchOther, NOT_IN_WORKSPACE);
    });
  });
});
