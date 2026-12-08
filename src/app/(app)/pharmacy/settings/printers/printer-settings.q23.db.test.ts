/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const runtimeUrl = process.env.TEST_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const fixture = vi.hoisted(() => ({
  context: vi.fn(),
  branches: vi.fn(),
  bridges: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: fixture.context }));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async (organizationId: string) => ({
    organizationId,
    enabledModules: ['pharmacy-counter'],
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    pharmacySales: {
      counterBranches: { useQuery: fixture.branches },
      counterReceiptFormat: { useQuery: () => ({ isLoading: true }) },
    },
    pharmacyPrinting: {
      bridges: { useQuery: fixture.bridges },
      enrollBridge: { useMutation: () => ({}) },
      revokeBridge: { useMutation: () => ({}) },
    },
  },
}));

const suffix = randomUUID();
const shop = `q23-shop-${suffix}`;
const otherShop = `q23-other-${suffix}`;
const owner = `q23-owner-${suffix}`;
const denied = `q23-denied-${suffix}`;
const cashier = `q23-cashier-${suffix}`;
const localBranch = `q23-main-${suffix}`;

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

describe.skipIf(!runtimeUrl)('Q23 printer permissions in PostgreSQL', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb(async (db) => {
      for (const id of [shop, otherShop]) {
        await db.organization.create({
          data: {
            id,
            slug: id,
            legalName: id,
            displayName: id,
            vertical: 'PHARMACY',
            status: 'ACTIVE',
          },
        });
      }
    });

    for (const [organizationId, id, name, active] of [
      [shop, localBranch, 'Q23 Main branch', true],
      [shop, `q23-closed-${suffix}`, 'Q23 Closed branch', false],
      [otherShop, `q23-foreign-${suffix}`, 'Q23 Foreign branch', true],
    ] as const) {
      await withTenantDb(organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            id,
            code: id,
            name,
            active,
            addressLine: '1 Synthetic Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
    }

    await withTenantDb(shop, async (db) => {
      const { seedDepartments } = await import('@/lib/test-support/departments');
      await seedDepartments(db, [shop], ['LEADERSHIP']);
      for (const [id, role] of [
        [owner, 'ADMIN'],
        [denied, 'ADMIN'],
        [cashier, 'EMPLOYEE'],
      ] as const) {
        await db.user.create({
          data: {
            id,
            name: id,
            email: `${id}@example.test`,
            department: 'LEADERSHIP',
            title: 'Counter',
            role,
            status: 'ACTIVE',
          },
        });
      }
      await db.pharmacyBranchAssignment.create({
        data: { userId: cashier, branchId: localBranch },
      });
      // OW3: these two ADMIN fixtures stand in for people who work across branches, so they hold
      // the personal all-branches grant; branch reach no longer follows role ADMIN.
      await db.userPermissionOverride.createMany({
        data: [owner, denied].map((userId) => ({
          userId,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW' as const,
          reason: 'OW3 personal all-branches grant',
        })),
      });
      await db.userPermissionOverride.create({
        data: {
          userId: denied,
          capability: 'admin:access',
          effect: 'DENY',
          reason: 'Synthetic Q23 fixture',
        },
      });
    });
  });

  async function renderAs(id: string, role: 'ADMIN' | 'EMPLOYEE') {
    const [{ createTRPCContext, router }, { pharmacySalesRouter }, { default: page }] =
      await Promise.all([
        import('@/server/trpc'),
        import('@/server/routers/pharmacy-sales'),
        import('./page'),
      ]);
    fixture.bridges.mockClear().mockReturnValue({ data: [] });
    fixture.context.mockResolvedValue({
      session: { expires: 'later', user: { id, role, organizationId: shop, status: 'ACTIVE' } },
      organization: { id: shop, vertical: 'PHARMACY' },
      support: null,
    });
    const ctx = await createTRPCContext();
    const branches = await router({ pharmacySales: pharmacySalesRouter })
      .createCaller(ctx)
      .pharmacySales.counterBranches();
    fixture.branches.mockReturnValue({ data: branches });
    return renderToStaticMarkup(await page());
  }

  it('offers credential actions to an owner only on the active branch in their workspace', async () => {
    const html = await renderAs(owner, 'ADMIN');
    expect(html).toContain('Q23 Main branch');
    expect(html).not.toContain('Q23 Closed branch');
    expect(html).not.toContain('Q23 Foreign branch');
    expect(fixture.bridges).toHaveBeenCalledExactlyOnceWith(
      { branchId: localBranch },
      { retry: false }
    );
  });

  it.each([
    ['cashier with an active branch assignment', cashier, 'EMPLOYEE'],
    ['administrator with an explicit capability denial', denied, 'ADMIN'],
  ] as const)('withholds bridge management from a %s', async (_label, id, role) => {
    const html = await renderAs(id, role);
    expect(html).toContain('Q23 Main branch');
    expect(html).toContain('Ask the owner to manage printers');
    expect(fixture.bridges).not.toHaveBeenCalled();
  });
});
