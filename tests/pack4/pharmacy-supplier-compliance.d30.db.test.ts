/** @vitest-environment node */
import { randomBytes } from 'node:crypto';
import type { Session } from 'next-auth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) {
  const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (!/(?:^|[_-])(test|e2e|tmp|disposable)(?:[_-]|$)/i.test(database)) {
    throw new Error('TEST_DATABASE_URL must name a disposable database.');
  }
  process.env.DATABASE_URL = databaseUrl;
}

// Skip request audit delivery, not the persisted policy history or evidence.
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const prefix = `d30_${randomBytes(6).toString('hex')}`;
const primary = `${prefix}_primary`;
const secondary = `${prefix}_secondary`;
const assignedBranch = `${prefix}_assigned`;
const otherBranch = `${prefix}_other`;
const supplierId = `${prefix}_supplier`;
const purchaseOrderId = `${prefix}_purchase`;
const absentPurchaseOrderId = `${prefix}_absent`;
const assignedPurchaseOrderId = `${prefix}_assigned_purchase`;

type Tenant = typeof primary | typeof secondary;
type Actor = { organizationId: Tenant; id: string; role: 'ADMIN' | 'EMPLOYEE' };
const owner = (organizationId: Tenant): Actor => ({
  organizationId,
  id: `${organizationId}_owner`,
  role: 'ADMIN',
});
const buyer: Actor = {
  organizationId: primary,
  id: `${primary}_buyer`,
  role: 'EMPLOYEE',
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let policyStore: typeof import('@/lib/pharmacy/supplier-compliance-policy');
let disconnect: (() => Promise<void>) | undefined;
type Router =
  (typeof import('@/server/routers/pharmacy-supplier-compliance'))['pharmacySupplierComplianceRouter'];
type MountedCaller = { pharmacySupplierCompliance: ReturnType<Router['createCaller']> };
let createCaller: (ctx: TRPCContext) => MountedCaller;
let update: Parameters<MountedCaller['pharmacySupplierCompliance']['setPolicy']>[0];

function call<T>(
  actor: Actor,
  run: (api: MountedCaller['pharmacySupplierCompliance']) => Promise<T>,
  licensed = true
) {
  return withTenantDb(
    actor.organizationId,
    (db) => {
      const entitlements: TRPCContext['entitlements'] = {
        organizationId: actor.organizationId,
        vertical: 'PHARMACY',
        enabledModules: licensed ? ['pharmacy-procurement'] : [],
        modules: [],
        limits: {},
        seatLimit: 5,
        activeSeats: 2,
      };
      const session: Session = {
        expires: '2099-01-01T00:00:00Z',
        user: {
          id: actor.id,
          role: actor.role,
          department: 'LEADERSHIP',
          status: 'ACTIVE',
          organizationId: actor.organizationId,
          organizationSlug: actor.organizationId,
          organizationStatus: 'ACTIVE',
          name: 'Fixture staff',
          email: `${actor.id}@example.test`,
          title: 'Fixture staff',
        },
      };
      return run(
        createCaller({
          db,
          entitlements,
          session,
          organization: null,
          support: null,
          audit: { detail: {} },
          requestMeta: { ip: null, userAgent: null },
        }).pharmacySupplierCompliance
      );
    },
    { userId: actor.id }
  );
}

async function seedActor(db: ScopedDb, actor: Actor, key: string, capability: string) {
  const role = await db.organizationRole.create({
    data: {
      key,
      name: key,
      isSystem: key === 'owner',
      permissions: { create: { capability, effect: 'ALLOW' } },
    },
  });
  await db.user.create({
    data: {
      id: actor.id,
      name: `Fixture ${key}`,
      email: `${actor.id}@example.test`,
      department: 'LEADERSHIP',
      role: actor.role,
      title: 'Fixture staff',
      status: 'ACTIVE',
      organizationRoleId: role.id,
    },
  });
}

function evidenceCount(organizationId: Tenant) {
  return withTenantDb(organizationId, async (db) => {
    const [row] = await db.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pharmacy_supplier_compliance_skips
       WHERE "organizationId" = ${organizationId}`;
    return row?.count;
  });
}

describe.skipIf(!databaseUrl)('D30 supplier compliance authorization', () => {
  beforeAll(async () => {
    process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
    const scoped = await import('@/lib/tenancy/scoped-db');
    ({ withTenantDb, withPlatformDb } = scoped);
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(withPlatformDb);

    policyStore = await import('@/lib/pharmacy/supplier-compliance-policy');
    const { SUPPLIER_COMPLIANCE_WARNING } = await import('@/lib/pharmacy/supplier-compliance');
    update = {
      checksEnabled: false,
      expectedVersion: 0,
      acknowledgement: { accepted: true, warningVersion: SUPPLIER_COMPLIANCE_WARNING.version },
    };
    const { router } = await import('@/server/trpc');
    const { pharmacySupplierComplianceRouter } =
      await import('@/server/routers/pharmacy-supplier-compliance');
    // The production namespace is needed for the real tRPC module middleware.
    createCaller = router({
      pharmacySupplierCompliance: pharmacySupplierComplianceRouter,
    }).createCaller;

    const { seedDepartments } = await import('@/lib/test-support/departments');
    for (const organizationId of [primary, secondary]) {
      await withPlatformDb(
        (tx) => tx.$executeRaw`
        INSERT INTO organizations
          (id, slug, "legalName", "displayName", vertical, status, "deploymentMode",
           "createdAt", "updatedAt")
        VALUES (${organizationId}, ${organizationId}, ${organizationId}, ${organizationId},
                'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`
      );
      await withTenantDb(organizationId, async (tx) => {
        await seedDepartments(tx, [organizationId], ['LEADERSHIP']);
        await seedActor(tx, owner(organizationId), 'owner', 'pharmacy:*');
      });
    }

    await withTenantDb(primary, async (tx) => {
      await seedActor(tx, buyer, 'branch-buyer', 'pharmacy:procurement');
      for (const [id, code] of [
        [assignedBranch, 'A'],
        [otherBranch, 'B'],
      ]) {
        await tx.pharmacyBranch.create({
          data: {
            id,
            code,
            name: `Fixture branch ${code}`,
            addressLine: 'Fixture',
            city: 'Fixture',
            provinceCode: 'PB',
          },
        });
      }
      await tx.pharmacyBranchAssignment.create({
        data: { branchId: assignedBranch, userId: buyer.id },
      });
      await tx.pharmacySupplier.create({
        data: { id: supplierId, name: 'Fixture distributor', authorized: true },
      });
    });
    await expect(call(owner(primary), (api) => api.setPolicy(update))).resolves.toMatchObject({
      changed: true,
      policy: { version: 1, checksEnabled: false },
    });
    await withTenantDb(
      primary,
      async (tx) => {
        await tx.pharmacyPurchaseOrder.create({
          data: {
            id: purchaseOrderId,
            branchId: otherBranch,
            supplierId,
            reference: purchaseOrderId,
            createdByUserId: owner(primary).id,
          },
        });
        await tx.$executeRaw`
        INSERT INTO pharmacy_supplier_compliance_skips
          ("organizationId", operation, "supplierId", "purchaseOrderId", "reference",
           "policyVersion", "supplierAuthorized", "licenceStatus", "actorUserId")
        VALUES (${primary}, 'PURCHASE_ORDER_CREATE', ${supplierId}, ${purchaseOrderId},
                ${purchaseOrderId}, 1, true, 'NONE', ${owner(primary).id})`;
        expect(
          await tx.pharmacyBranchAssignment.findMany({
            where: { userId: buyer.id, active: true },
            select: { branchId: true },
          })
        ).toEqual([{ branchId: assignedBranch }]);
      },
      { userId: owner(primary).id }
    );
  }, 60_000);

  afterAll(async () => {
    if (!disconnect) return;
    try {
      await withPlatformDb(async (tx) => {
        await tx.$executeRaw`DELETE FROM pharmacy_purchase_orders WHERE id IN (${purchaseOrderId}, ${assignedPurchaseOrderId}) AND "organizationId" = ${primary}`;
        await tx.$executeRaw`DELETE FROM organizations WHERE id IN (${primary}, ${secondary})`;
      });
    } finally {
      await disconnect();
    }
  });

  // The existing DEV-753 suite tests the finer-grained persisted rights. Its standalone
  // subrouter caller does not exercise the namespace-based procurement entitlement.
  it.each([
    ['policy', (api: MountedCaller['pharmacySupplierCompliance']) => api.policy()],
    ['history', (api: MountedCaller['pharmacySupplierCompliance']) => api.history()],
    ['skips', (api: MountedCaller['pharmacySupplierCompliance']) => api.skips({ purchaseOrderId })],
    [
      'setPolicy',
      (api: MountedCaller['pharmacySupplierCompliance']) =>
        api.setPolicy({
          checksEnabled: true,
          expectedVersion: 1,
        }),
    ],
  ] as const)(
    '%s requires the procurement module even for a tenant owner',
    async (_procedure, invoke) => {
      await expect(
        call(owner(primary), (api): Promise<unknown> => invoke(api), false)
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'The pharmacy-procurement module is not enabled for this organization.',
      });
      await expect(call(owner(primary), (api) => api.policy())).resolves.toMatchObject({
        policy: { version: 1, checksEnabled: false },
      });
      await expect(call(owner(primary), (api) => api.history())).resolves.toHaveLength(1);
      expect(await evidenceCount(primary)).toBe(1);
    }
  );

  it('a branch buyer sees the shared policy flag but cannot read history or change it', async () => {
    const refusal = {
      code: 'FORBIDDEN',
      message:
        'Only the pharmacy owner or an administrator with pharmacy settings access can change supplier compliance checks.',
    };
    const before = await call(owner(primary), (api) => api.history());
    await expect(call(buyer, (api) => api.policy())).resolves.toMatchObject({
      policy: { version: 1, checksEnabled: false },
      canManage: false,
    });
    await expect(call(buyer, (api) => api.history())).rejects.toMatchObject(refusal);
    await expect(
      call(buyer, (api) => api.setPolicy({ checksEnabled: true, expectedVersion: 1 }))
    ).rejects.toMatchObject(refusal);
    await expect(call(owner(primary), (api) => api.history())).resolves.toEqual(before);
    await expect(call(owner(primary), (api) => api.policy())).resolves.toMatchObject({
      policy: { version: 1, checksEnabled: false },
    });
  });

  it('skips cannot distinguish a foreign order with stored evidence from an absent order', async () => {
    const lookup = (actor: Actor, id: string) =>
      call(actor, (api) => api.skips({ purchaseOrderId: id }));
    await expect(lookup(owner(primary), purchaseOrderId)).resolves.toEqual([
      expect.objectContaining({ purchaseOrderId, supplierId }),
    ]);
    await expect(lookup(owner(secondary), absentPurchaseOrderId)).resolves.toEqual([]);
    await expect(lookup(owner(secondary), purchaseOrderId)).resolves.toEqual([]);
    expect(await evidenceCount(primary)).toBe(1);
    expect(await evidenceCount(secondary)).toBe(0);
  });

  it('skips does not forward an unassigned order to the unscoped evidence reader', async () => {
    // Replace only the evidence I/O. The mounted caller, runtime-role branch assignment,
    // live permissions and resolver all stay real. No branch evidence is read in this case.
    const read = vi.spyOn(policyStore, 'readSupplierComplianceSkips').mockResolvedValue([]);
    try {
      const lookup = (id: string) => call(buyer, (api) => api.skips({ purchaseOrderId: id }));
      const absent = await lookup(absentPurchaseOrderId);
      read.mockClear();
      const unassigned = await lookup(purchaseOrderId);
      expect({ absent, unassigned, evidenceReads: read.mock.calls.length }).toEqual({
        absent: [],
        unassigned: [],
        evidenceReads: 0,
      });
    } finally {
      read.mockRestore();
    }
  });

  it('skips by supplier returns only evidence of the buyer’s admitted branches', async () => {
    await withTenantDb(
      primary,
      async (tx) => {
        await tx.pharmacyPurchaseOrder.create({
          data: {
            id: assignedPurchaseOrderId,
            branchId: assignedBranch,
            supplierId,
            reference: assignedPurchaseOrderId,
            createdByUserId: owner(primary).id,
          },
        });
        await tx.$executeRaw`
        INSERT INTO pharmacy_supplier_compliance_skips
          ("organizationId", operation, "supplierId", "purchaseOrderId", "reference",
           "policyVersion", "supplierAuthorized", "licenceStatus", "actorUserId")
        VALUES (${primary}, 'PURCHASE_ORDER_CREATE', ${supplierId}, ${assignedPurchaseOrderId},
                ${assignedPurchaseOrderId}, 1, true, 'NONE', ${owner(primary).id})`;
      },
      { userId: owner(primary).id }
    );
    const bySupplier = (actor: Actor) =>
      call(actor, async (api) =>
        (await api.skips({ supplierId })).map((row) => row.purchaseOrderId).sort()
      );
    await expect(bySupplier(buyer)).resolves.toEqual([assignedPurchaseOrderId]);
    await expect(bySupplier(owner(primary))).resolves.toEqual(
      [assignedPurchaseOrderId, purchaseOrderId].sort()
    );
    await expect(bySupplier(owner(secondary))).resolves.toEqual([]);
  });
});
