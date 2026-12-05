// @vitest-environment node
/** Real report/ABAC/entitlement/audit/RLS path; requires a migrated disposable TEST_DATABASE_URL. */
import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TenantActor } from '@/lib/tenancy/tenant-actor';
const harness = vi.hoisted(() => ({ actor: vi.fn(), db: null as ScopedDb | null }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: harness.actor }));
// Supply the test's transaction at the request boundary. All security decisions,
// entitlement resolution, report queries, and audit writes remain real.
vi.mock('@/server/trpc', async () => {
  const actual = await vi.importActual<typeof import('@/server/trpc')>('@/server/trpc');
  return {
    ...actual,
    createTRPCContext: (opts: Parameters<typeof actual.createTRPCContext>[0]) =>
      actual.createTRPCContext({ ...opts, db: harness.db!, auditDb: harness.db! }),
  };
});

import Page from './page';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const org = `q11_${randomUUID()}`;
const branch = `${org}_branch`;
const otherBranch = `${org}_other_branch`;
const user = `${org}_owner`;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

beforeAll(async () => {
  if (!url) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  const { seedDepartments, ensurePlatformModule } = await import('@/lib/test-support/departments');
  withTenantDb = scoped.withTenantDb;
  await assertRlsEnforcingRole(scoped.withPlatformDb);
  const reportsModule = await scoped.withPlatformDb(async (db) => {
    await db.organization.createMany({
      data: [org].map((id) => ({
        id,
        slug: id,
        legalName: id,
        displayName: id,
        vertical: 'PHARMACY' as const,
        status: 'ACTIVE' as const,
        deploymentMode: 'SHARED' as const,
      })),
    });
    return ensurePlatformModule(db, 'pharmacy-reports', {
      name: 'Pharmacy reports',
      category: 'Pharmacy',
    });
  });
  for (const organizationId of [org]) {
    await withTenantDb(organizationId, async (db) => {
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      await db.organizationModule.create({
        data: { moduleId: reportsModule.id, status: 'ENABLED' },
      });
      await db.pharmacyBranch.create({
        data: {
          id: branch,
          code: 'MAIN',
          name: 'Main pharmacy',
          addressLine: '1 Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: otherBranch,
          code: 'OTHER',
          name: 'Second pharmacy',
          addressLine: '2 Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      const role = await db.organizationRole.create({
        data: {
          key: 'owner',
          name: 'Owner',
          isSystem: true,
          permissions: {
            create: [
              { capability: 'reports:operational', effect: 'ALLOW' },
              { capability: 'reports:financial', effect: 'ALLOW' },
            ],
          },
        },
      });
      await db.user.create({
        data: {
          id: user,
          name: 'Owner',
          email: `${organizationId}@example.test`,
          department: 'LEADERSHIP',
          title: 'Owner',
          role: 'ADMIN',
          status: 'ACTIVE',
          organizationRoleId: role.id,
        },
      });
      if (organizationId === org) {
        await db.financeJournalEntry.create({
          data: {
            id: `${org}_entry`,
            sourceKind: 'PHARMACY_SALE_LINE',
            sourceId: 'synthetic-source',
            description: 'Synthetic interbranch entry',
            currency: 'PKR',
            actorId: user,
            occurredAt: new Date('2026-10-01T12:00:00Z'),
            idempotencyKey: 'synthetic-entry',
            lines: {
              create: [
                {
                  branchId: otherBranch,
                  accountCode: 'CASH',
                  side: 'DEBIT',
                  amountMinor: 30000,
                },
                {
                  branchId: branch,
                  accountCode: 'SALES_REVENUE',
                  side: 'CREDIT',
                  amountMinor: 30000,
                },
              ],
            },
          },
        });
      }
    });
  }
  harness.actor.mockResolvedValue({
    session: {
      expires: '2099-01-01',
      user: { id: user, role: 'ADMIN', status: 'ACTIVE', organizationId: org },
    },
    organization: { id: org, vertical: 'PHARMACY', status: 'ACTIVE' },
    support: null,
  } as TenantActor);
}, 30_000);

describe.skipIf(!url)('journal lookup against posted database amounts', () => {
  it('shows the scoped credit in rupees and keeps the signed difference', async () => {
    const output = await withTenantDb(org, async (db) => {
      harness.db = db;
      return renderToStaticMarkup(
        await Page({
          searchParams: Promise.resolve({
            branchId: branch,
            entryId: `${org}_entry`,
            fromDate: '2026-10-01',
            fromTime: '00:00',
            toDate: '2026-10-02',
            toTime: '00:00',
          }),
        })
      );
    });
    expect(output).toContain('>Rs 300.00</td>');
    expect(output).toContain('Rs 0.00 / Rs 300.00 / Rs -300.00');
  });
});
