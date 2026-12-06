import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

export type Gate = 'financial' | 'operational' | 'safety' | 'filing' | 'module';
export const day = 86_400_000;
export const now = new Date();
export const yesterday = new Date(now.getTime() - day);
export const date = (value: Date) => value.toISOString().slice(0, 10);
export const period = { from: date(yesterday), to: date(yesterday) };
export const dates = { from: new Date(now.getTime() - 2 * day), to: now };

export const runtimeUrl = process.env.TEST_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

export type Api = ReturnType<
  typeof import('@/server/routers/pharmacy-reports').pharmacyReportsRouter.createCaller
>;

export const evidence = (branchId: string) => ({
  branchId,
  pv: `${branchId}_pv`,
  ready: `${branchId}_ready`,
  window: `${branchId}_season`,
  scan: `${branchId}_scan`,
  signal: `${branchId}_signal`,
  lot: `${branchId}_lot`,
});
export type Evidence = ReturnType<typeof evidence>;
type Org = Awaited<ReturnType<typeof seedOrg>>;

async function branchContext(db: ScopedDb, branchId = '') {
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;
}

async function seedOrg(db: ScopedDb, id: string, secondary: boolean) {
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { pharmacyDashboardDefault } = await import('@/lib/pharmacy/dashboard');
  const currency = secondary ? 'PKR' : 'USD';
  await db.organization.create({
    data: {
      id,
      slug: id,
      displayName: id,
      legalName: id,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      timezone: 'UTC',
      currency,
    },
  });
  await seedDepartments(db, [id], ['LEADERSHIP']);
  const assigned = evidence(`${id}_assigned`);
  const sibling = evidence(`${id}_sibling`);
  const supplier = await db.pharmacySupplier.create({ data: { name: `${id}_synthetic_supplier` } });
  for (const { branchId } of [assigned, sibling]) {
    await db.pharmacyBranch.create({
      data: {
        id: branchId,
        code: branchId,
        name: branchId,
        addressLine: 'Synthetic',
        city: 'Synthetic',
        provinceCode: 'PB',
      },
    });
  }
  async function actor(
    key: string,
    denied: Gate | 'all' | null = null,
    branchId = assigned.branchId
  ) {
    const grant = {
      'reports:operational': denied !== 'operational' && denied !== 'all',
      'reports:financial': denied !== 'financial' && denied !== 'all',
      'pharmacy:safety': !['all', 'safety', 'filing'].includes(denied ?? ''),
      'pharmacy:dispense': denied !== 'all' && denied !== 'filing',
      'pharmacy:manage': false,
      'admin:access': false,
    } as const;
    const role = await db.organizationRole.create({
      data: {
        key,
        name: key,
        permissions: {
          create: Object.entries(grant).map(([capability, allowed]) => ({
            capability,
            effect: allowed ? ('ALLOW' as const) : ('DENY' as const),
          })),
        },
      },
    });
    const user = await db.user.create({
      data: {
        name: key,
        email: `${id}_${key}@example.test`,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        title: key,
        organizationRoleId: role.id,
      },
    });
    if (branchId) await db.pharmacyBranchAssignment.create({ data: { branchId, userId: user.id } });
    return user.id;
  }
  const member = await actor('d24-member');
  const targetMember = await actor('d24-sibling-member', null, sibling.branchId);
  const denied = {
    financial: await actor('d24-no-financial', 'financial'),
    operational: await actor('d24-no-operational', 'operational'),
    safety: await actor('d24-no-safety', 'safety'),
    filing: await actor('d24-no-filing', 'filing'),
    module: member,
  };
  const support = await actor('d24-support', 'all');
  const managerRole = await db.organizationRole.create({
    data: {
      key: 'd24-manager',
      name: 'd24-manager',
      permissions: {
        create: [
          { capability: 'pharmacy:manage', effect: 'ALLOW' },
          { capability: 'admin:access', effect: 'DENY' },
        ],
      },
    },
  });
  const manager = await db.user.create({
    data: {
      name: 'Synthetic manager',
      email: `${id}_manager@example.test`,
      role: 'EMPLOYEE',
      department: 'LEADERSHIP',
      title: 'Synthetic manager',
      organizationRoleId: managerRole.id,
    },
  });
  await db.pharmacyBranchAssignment.create({
    data: { branchId: assigned.branchId, userId: manager.id },
  });
  const layout = pharmacyDashboardDefault('ADMIN');
  layout.widgets[0]!.visible = false;
  await db.user.update({
    where: { id: targetMember },
    data: { preferences: { pharmacyDashboard: layout } },
  });

  for (const target of [assigned, sibling]) {
    await branchContext(db, target.branchId);
    const { branchId } = target;
    const user = branchId === assigned.branchId ? member : targetMember;
    for (const [reportId, state] of [
      [target.pv, 'DRAFT'],
      [target.ready, 'READY'],
    ] as const) {
      await db.pharmacyPharmacovigilanceReport.create({
        data: {
          id: reportId,
          branchId,
          createdByUserId: user,
          occurredAt: yesterday,
          kind: 'ADVERSE_DRUG_REACTION',
          assertedDescription: `${reportId} synthetic observation`,
          state,
        },
      });
    }
    await db.pharmacySeasonalWindow.create({
      data: {
        id: target.window,
        branchId,
        kind: 'CUSTOM',
        label: target.window,
        startDate: new Date(period.from),
        endDate: new Date(date(now)),
        createdByUserId: user,
        updatedByUserId: user,
      },
    });
    await db.pharmacyAnomalySignal.create({
      data: {
        id: target.signal,
        branchId,
        kind: 'CASH_VARIANCE',
        dedupKey: target.signal,
        severity: 'REVIEW',
        scope: { branchId },
        policyVersion: 'd24',
        exactNumbers: {},
        explanation: target.signal,
        dataWindowStart: yesterday,
        dataWindowEnd: now,
        sourceObservedAt: now,
        freshnessSeconds: 60,
        computedAt: now,
      },
    });
    await db.pharmacyPackAuthenticationScan.create({
      data: {
        id: target.scan,
        branchId,
        source: 'RECEIVING',
        status: 'FLAGGED',
        issues: ['Synthetic flag'],
        explanation: target.scan,
        advisory: true,
        scannedByUserId: user,
      },
    });
    await db.pharmacyOwnerDigestSetting.create({
      data: { branchId, userId: user, enabled: false, timeMinutes: 420 },
    });
  }
  await branchContext(db);
  return {
    id,
    currency,
    assigned,
    sibling,
    supplier,
    member,
    targetMember,
    denied,
    support,
    manager: manager.id,
    layout,
  };
}

async function snapshot(db: ScopedDb, org: Org) {
  const where = { organizationId: org.id };
  const orderBy = { id: 'asc' } as const;
  const pv = [];
  for (const { branchId } of [org.assigned, org.sibling]) {
    await branchContext(db, branchId);
    pv.push(
      await db.pharmacyPharmacovigilanceReport.findMany({ where: { ...where, branchId }, orderBy })
    );
  }
  await branchContext(db);
  return {
    pv,
    seasons: await db.pharmacySeasonalWindow.findMany({ where, orderBy }),
    scans: await db.pharmacyPackAuthenticationScan.findMany({ where, orderBy }),
    scanEvents: await db.pharmacyPackAuthenticationEvent.findMany({ where, orderBy }),
    signals: await db.pharmacyAnomalySignal.findMany({ where, orderBy }),
    signalEvents: await db.pharmacyAnomalySignalEvent.findMany({ where, orderBy }),
    returns: await db.pharmacyPurchaseReturn.findMany({ where, orderBy, include: { lines: true } }),
    digest: await db.pharmacyOwnerDigestSetting.findMany({ where, orderBy }),
    users: await db.user.findMany({
      where,
      select: { id: true, preferences: true, updatedAt: true },
      orderBy,
    }),
  };
}

export type Options = {
  licensed?: boolean;
  support?: boolean;
  branchScope?: string;
  manager?: boolean;
};
export async function fixture(
  run: (f: {
    target: Org;
    foreign: Org;
    withApi: <T>(
      org: Org,
      userId: string,
      options: Options,
      exercise: (api: Api) => Promise<T>
    ) => Promise<T>;
    state: (org: Org) => ReturnType<typeof snapshot>;
    seed: <T>(prepare: (db: ScopedDb, org: Org) => Promise<T>) => Promise<T>;
  }) => Promise<void>
) {
  const { withTenantDb, withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
  const { pharmacyReportsRouter } = await import('@/server/routers/pharmacy-reports');
  const id = `d24_${randomUUID().replaceAll('-', '')}`;
  const foreignId = `d24_${randomUUID().replaceAll('-', '')}`;
  const rollback = new Error('d24 fixture rollback');
  try {
    await withTenantDb(
      id,
      async (db) => {
        const [runtime] = await db.$queryRaw<
          { rolsuper: boolean; rolbypassrls: boolean; owns_database: boolean; version: number }[]
        >`
        SELECT r.rolsuper, r.rolbypassrls, d.datdba = r.oid AS owns_database,
          current_setting('server_version_num')::integer / 10000 AS version
        FROM pg_roles r JOIN pg_database d ON d.datname = current_database()
        WHERE r.rolname = current_user`;
        expect(runtime).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          owns_database: false,
          version: 16,
        });
        const [owner] = await db.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
        SELECT r.rolsuper, r.rolbypassrls FROM pg_database d
        JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = current_database()`;
        expect(owner).toEqual({ rolsuper: false, rolbypassrls: false });

        const target = await seedOrg(db, id, false);
        const foreign = await withOrganizationDefaults(db, foreignId, (tx) =>
          seedOrg(tx, foreignId, true)
        );
        await run({
          target,
          foreign,
          state: (org) => withOrganizationDefaults(db, org.id, (tx) => snapshot(tx, org)),
          seed: (prepare) => withOrganizationDefaults(db, target.id, (tx) => prepare(tx, target)),
          withApi: (org, userId, options, exercise) =>
            withOrganizationDefaults(db, org.id, async (tx) => {
              await branchContext(tx);
              await tx.$queryRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
              // Supply only assigned branches to resolvers whose production grant is tenant-wide.
              // The constrained query still runs in PostgreSQL, and the resolver, gates, and RLS stay real.
              const scoped = options.branchScope ? restrictBranchList(tx, options.branchScope) : tx;
              const role = options.manager ? 'EMPLOYEE' : 'ADMIN';
              const ctx = {
                db: scoped,
                entitlements: {
                  organizationId: org.id,
                  enabledModules: options.licensed === false ? [] : ['pharmacy-reports'],
                  modules: [],
                  limits: {},
                  activeSeats: 1,
                  seatLimit: 20,
                },
                session: {
                  expires: 'later',
                  user: { id: userId, organizationId: org.id, role, status: 'ACTIVE' },
                },
                organization: {
                  id: org.id,
                  vertical: 'PHARMACY',
                  status: 'ACTIVE',
                  timezone: 'UTC',
                  currency: org.currency,
                },
                support: options.support
                  ? {
                      supportSessionId: 'd24-support-session',
                      organizationId: org.id,
                      tenantUserId: userId,
                      tenantUserRole: role,
                      platformUserId: 'd24-platform-operator',
                      expiresAt: new Date(Date.now() + day),
                      reason: 'Synthetic assistance',
                    }
                  : null,
                requestMeta: { ip: null, userAgent: null },
                audit: { detail: {} },
              } as unknown as TRPCContext;
              try {
                return await exercise(pharmacyReportsRouter.createCaller(ctx));
              } finally {
                await branchContext(tx);
                await tx.$queryRaw`SELECT set_config('app.current_user_id', '', true)`;
              }
            }),
        });
        throw rollback;
      },
      { skipDrain: true, timeout: 30_000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

function restrictBranchList(db: ScopedDb, branchId: string): ScopedDb {
  const branches = new Proxy(db.pharmacyBranch, {
    get(delegate, key, receiver) {
      if (key === 'findMany') {
        return (args: { where?: object }) =>
          delegate.findMany({
            ...args,
            where: { ...args.where, id: branchId },
          });
      }
      return Reflect.get(delegate, key, receiver);
    },
  });
  return new Proxy(db, {
    get(target, key, receiver) {
      return key === 'pharmacyBranch' ? branches : Reflect.get(target, key, receiver);
    },
  });
}

export async function seedRetryEvidence(
  db: ScopedDb,
  org: Org,
  procedure: 'proposeExpiryReturn' | 'refreshAnomalies'
) {
  const { branchId } = org.assigned;
  const { member: actorId, id: organizationId } = org;
  if (procedure === 'refreshAnomalies') {
    await db.pharmacyDailyClose.create({
      data: {
        branchId,
        businessDate: new Date(period.from),
        sequence: 1,
        grossSalesMinor: 100_000,
        refundTotalMinor: 0,
        netSalesMinor: 100_000,
        cashExpectedMinor: 100_000,
        cashCountedMinor: 10_000,
        cashVarianceMinor: -90_000,
        sourceHash: `${branchId}_close`,
        isFinal: true,
        actorId,
      },
    });
    return;
  }

  const medicine = await db.medicine.create({
    data: {
      productName: `${branchId}_synthetic_medicine`,
      productFamily: 'PHARMACEUTICAL',
      presentations: { create: { organizationId, presentation: 'Synthetic pack' } },
    },
    include: { presentations: true },
  });
  const pack = await db.packLevel.create({
    data: {
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: `${branchId}_pack`,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: yesterday,
    },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { branchId, code: 'D24', name: 'Synthetic store', kind: 'STORE' },
  });
  const supplierId = org.supplier.id;
  await db.pharmacySupplier.update({
    where: { id: supplierId },
    data: {
      authorized: true,
      licences: {
        create: {
          licenceType: 'DRUG_SALE',
          licenceNumber: `${branchId}_licence`,
          issuingAuthority: 'Synthetic testing authority',
          issuedAt: new Date(now.getTime() - 60 * day),
          expiresAt: new Date(now.getTime() + 60 * day),
          verifiedAt: new Date(yesterday.getTime() - day),
          verifiedByUserId: org.denied.financial,
        },
      },
    },
  });
  await db.pharmacySupplierRelationship.create({
    data: { supplierId, branchId, expiryReturnWindowDays: 30 },
  });
  const receipt = await db.pharmacyGoodsReceipt.create({
    data: {
      branchId,
      reference: `${branchId}_receipt`,
      supplierId,
      supplierInvoiceRef: `${branchId}_invoice`,
      supplierInvoiceDate: yesterday,
      warrantyEvidenceRef: 'D24 synthetic warranty',
      receivedByUserId: actorId,
      receivedAt: yesterday,
      directPurchase: true,
      bypassReason: 'Synthetic direct purchase',
      bypassApprovedByUserId: org.denied.financial,
      bypassApprovedAt: yesterday,
      lines: {
        create: {
          lineNumber: 1,
          medicineId: medicine.id,
          packLevelId: pack.id,
          batchNumber: 'D24',
          printedExpiry: new Date(now.getTime() + 12 * day),
          expiryPrecision: 'DAY',
          printedMrpMinor: 300,
          canonicalUnitsPerPack: 10,
          receivedPacks: 4,
          receivedCanonicalUnits: 40,
          acceptedCanonicalUnits: 40,
          invoicedPricePerPackMinor: 200,
          unitCostMinor: 20,
          stockLocationId: location.id,
        },
      },
    },
  });
  const { postGoodsReceipt } = await import('@/lib/pharmacy/goods-receipt');
  const posted = await postGoodsReceipt(
    db,
    { organizationId, branchId, actorId },
    {
      goodsReceiptId: receipt.id,
      at: yesterday,
    }
  );
  org.assigned.lot = posted.lines[0]!.inventoryLotId;
  await db.pharmacySale.create({
    data: {
      branchId,
      status: 'COMPLETED',
      createdByUserId: actorId,
      completedAt: new Date(now.getTime() - 10 * day),
      businessDate: new Date(now.getTime() - 10 * day),
    },
  });
}
