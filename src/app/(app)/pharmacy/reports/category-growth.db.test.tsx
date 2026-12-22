// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '@/server/trpc';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const request = vi.hoisted(() => ({ ctx: null as TRPCContext | null }));
vi.mock('@/server/trpc', async (original) => ({
  ...(await original<typeof import('@/server/trpc')>()),
  createTRPCContext: async () => request.ctx,
}));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const url = process.env.TEST_DATABASE_URL;
const prefix = 'growth_' + randomUUID();
describe.skipIf(!url)('Category Growth route with restricted PostgreSQL', () => {
  let scoped: typeof import('@/lib/tenancy/scoped-db');
  let page: typeof import('./page').default;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    page = (await import('./page')).default;
    for (const org of [prefix, prefix + '_foreign']) {
      await scoped.withTenantDb(org, async (db) => {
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
        await seedDepartments(db, [org], ['LEADERSHIP']);
        const role = await db.organizationRole.create({
          data: {
            key: 'report-reader',
            name: 'Report reader',
            permissions: {
              create: [
                { capability: 'reports:financial', effect: 'ALLOW' },
                { capability: 'reports:operational', effect: 'ALLOW' },
                { capability: 'admin:access', effect: 'DENY' },
              ],
            },
          },
        });
        for (const name of ['East', 'West', 'Unassigned']) {
          const branchId = org + name;
          await db.pharmacyBranch.create({
            data: {
              id: branchId,
              code: name,
              name,
              addressLine: 'Test',
              city: 'Test',
              provinceCode: 'TS',
            },
          });
          if (name === 'Unassigned') continue;
          const userId = branchId + '_reader';
          await db.user.create({
            data: {
              id: userId,
              name,
              email: userId.toLowerCase() + '@example.test',
              role: 'ADMIN',
              status: 'ACTIVE',
              organizationRoleId: role.id,
              department: 'LEADERSHIP',
              title: 'Reports',
            },
          });
          await db.pharmacyBranchAssignment.create({ data: { userId, branchId } });
        }
      });
    }
  });
  async function open(actor: string, branchId: string) {
    const userId = prefix + actor + '_reader';
    return scoped.withTenantDb(
      prefix,
      async (db) => {
        request.ctx = {
          db,
          organization: { id: prefix, vertical: 'PHARMACY', currency: 'PKR', timezone: 'UTC' },
          entitlements: {
            organizationId: prefix,
            enabledModules: ['pharmacy-reports'],
            modules: [],
            limits: {},
          },
          session: {
            user: {
              id: userId,
              organizationId: prefix,
              role: 'ADMIN',
              status: 'ACTIVE',
              department: 'LEADERSHIP',
            },
          },
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        } as unknown as TRPCContext;
        return renderToStaticMarkup(
          await page({
            searchParams: Promise.resolve({
              section: 'category-growth',
              branch: branchId,
              from: '2026-10-01',
              to: '2026-10-07',
            }),
          })
        );
      },
      { userId }
    );
  }
  it.each(['East', 'West'])('opens the %s assigned scope', async (actor) => {
    const html = await open(actor, prefix + actor);
    expect(html).toContain('Total branch sales: PKR 0.00');
    expect(html).toContain('>' + actor + '</h2>');
  });
  it.each(['West', 'Unassigned', '_foreignEast'])(
    'excludes %s from the East reader',
    async (requested) => {
      const html = await open('East', prefix + requested);
      expect(html).not.toContain('Total branch sales');
      expect(html).toContain('Available branches');
      expect(html).toContain('>East</a>');
      expect(html).not.toMatch(/>(West|Unassigned)<\/a>/);
    }
  );
});
