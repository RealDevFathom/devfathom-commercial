import { randomUUID } from 'node:crypto';

import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test')
  ) {
    throw new Error('Q26 requires a disposable local PostgreSQL database ending in _test.');
  }
  process.env.DATABASE_URL = databaseUrl;
}

const request = vi.hoisted(() => ({ context: vi.fn(), caller: vi.fn() }));
vi.mock('./_lib/console', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_lib/console')>()),
  tenantContext: request.context,
  purchasingCaller: request.caller,
}));
vi.mock('@/lib/pharmacy/advice-access', () => ({
  readPharmacyAdviceAccess: async () => ({ reorder: false }),
}));
vi.mock('./suppliers/_lib/supplier-compliance', () => ({
  supplierComplianceCaller: async () => null,
  readPolicyForDisplay: async () => null,
  supplierChecksOn: () => true,
}));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const org = `q26-${randomUUID()}`;
const buyer = `${org}-buyer`;
const east = `${org}-east`;
const west = `${org}-west`;

type Scope = typeof import('@/lib/tenancy/scoped-db');
let scope: Scope;
let disconnect: (() => Promise<void>) | undefined;

describe.skipIf(!databaseUrl)('Q26 overview with real procurement branch assignments', () => {
  beforeAll(async () => {
    scope = await import('@/lib/tenancy/scoped-db');
    const { db } = await import('@/lib/db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(scope.withPlatformDb);
    await scope.withPlatformDb(
      (tx) => tx.$executeRaw`
      INSERT INTO organizations
        (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
      VALUES (${org}, ${org}, ${org}, ${org}, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
    `
    );
    await scope.withTenantDb(org, async (tx) => {
      await seedDepartments(tx, [org], ['LEADERSHIP']);
      const role = await tx.organizationRole.create({
        data: {
          key: 'procurement',
          name: 'Procurement',
          permissions: { create: { capability: 'pharmacy:procurement', effect: 'ALLOW' } },
        },
      });
      await tx.user.create({
        data: {
          id: buyer,
          name: 'Fixture Buyer',
          email: `${buyer}@example.test`,
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          department: 'LEADERSHIP',
          title: 'Buyer',
          organizationRoleId: role.id,
        },
      });
      for (const [id, code, name] of [
        [east, 'EAST', 'East Test Pharmacy'],
        [west, 'WEST', 'West Test Pharmacy'],
      ]) {
        await tx.pharmacyBranch.create({
          data: {
            id,
            code,
            name,
            addressLine: '1 Test Street',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
        await tx.pharmacyStockLocation.create({
          data: { branchId: id, code: code + '-STORE', name: name + ' store', kind: 'STORE' },
        });
      }
      await tx.pharmacyBranchAssignment.create({ data: { userId: buyer, branchId: west } });
    });
  });

  afterAll(async () => {
    try {
      if (scope)
        await scope.withPlatformDb(
          (tx) => tx.$executeRaw`DELETE FROM organizations WHERE id = ${org}`
        );
    } finally {
      await disconnect?.();
    }
  });

  it('opens exactly the active assignment returned by the real purchasing caller', async () => {
    const [{ default: Overview }, { pharmacyPurchasingRouter }] = await Promise.all([
      import('./page'),
      import('@/server/routers/pharmacy-purchasing'),
    ]);
    await scope.withTenantDb(
      org,
      async (db) => {
        const ctx = {
          db,
          entitlements: { organizationId: org, enabledModules: ['pharmacy-procurement'] },
          session: {
            expires: 'later',
            user: {
              id: buyer,
              organizationId: org,
              role: 'EMPLOYEE',
              status: 'ACTIVE',
              department: 'LEADERSHIP',
            },
          },
          organization: { id: org, vertical: 'PHARMACY', currency: 'PKR' },
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        };
        const caller = pharmacyPurchasingRouter.createCaller(
          ctx as Parameters<typeof pharmacyPurchasingRouter.createCaller>[0]
        );
        const workspace = await caller.workspace();
        expect(workspace.reachableBranchIds).toEqual([west]);
        expect(workspace.branches).toEqual([
          expect.objectContaining({ id: west, name: 'West Test Pharmacy' }),
        ]);
        expect(workspace.stockLocations).toEqual([
          expect.objectContaining({ branchId: west, code: 'WEST-STORE' }),
        ]);
        expect(JSON.stringify(workspace)).not.toContain(east);
        request.context.mockResolvedValue(ctx);
        request.caller.mockResolvedValue(caller);
        const html = renderToStaticMarkup(await Overview({ searchParams: Promise.resolve({}) }));
        expect(html).toContain('West Test Pharmacy · Current open receiving exceptions');
        expect(html).not.toContain('East Test Pharmacy');
        expect(html).not.toContain(east);
        expect(html).not.toContain('Unselected');

        const denied = renderToStaticMarkup(
          await Overview({ searchParams: Promise.resolve({ branch: east }) })
        );
        expect(denied).toContain('The requested branch is not available in this workspace.');
        expect(denied).not.toContain('East Test Pharmacy');
        expect(denied).not.toContain('West Test Pharmacy · Current open receiving exceptions');
      },
      { userId: buyer }
    );
  });
});
