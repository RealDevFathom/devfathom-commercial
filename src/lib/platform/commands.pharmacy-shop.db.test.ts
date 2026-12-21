// @vitest-environment node
/**
 * #2429 — exercise the real onboarding transaction and read its committed shops
 * through RLS. Use a disposable database without workers. The test leaves three
 * synthetic tenants and cancels their queued shared-provisioning jobs.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import type { PlatformIdentity } from '@/lib/platform/auth';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';

import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { executePlatformCommand } from './commands';

const testUrl = process.env.TEST_DATABASE_URL;
const describeIfDatabase = testUrl ? describe : describe.skip;
const suffix = randomBytes(6).toString('hex');
const packages = {
  PHARMACY: `shop-pharmacy-${suffix}`,
  AGENCY: `shop-agency-${suffix}`,
};
const actor: PlatformIdentity = {
  sessionId: `sess_shop_${suffix}`,
  id: `plat_shop_${suffix}`,
  name: 'Shop provisioning',
  email: `shop-${suffix}@test.local`,
  role: 'SUPER_ADMIN',
  expiresAt: new Date(Date.now() + 3_600_000),
  mfaEnabled: true,
};
const request = new Request('http://127.0.0.1/api/platform/control', { method: 'POST' });

async function createOrganization(slug: string, vertical: keyof typeof packages) {
  const payload = {
    slug,
    vertical,
    packageId: packages[vertical],
    deploymentMode: 'SHARED',
    legalName: slug,
    displayName: slug,
    timezone: 'Asia/Karachi',
    primaryContactName: 'Synthetic contact',
    primaryContactEmail: `ops-${slug}@test.local`,
    adminName: 'Synthetic administrator',
    adminEmail: `admin-${slug}@test.local`,
    adminPassword: randomBytes(24).toString('base64url'),
    ...(vertical === 'PHARMACY'
      ? {
          firstBranchName: 'Synthetic pharmacy',
          firstBranchAddress: 'Synthetic street',
          firstBranchCity: 'Karachi',
          firstBranchProvinceCode: 'PK-SD',
        }
      : {}),
  };
  await executePlatformCommand(actor, 'organization.create', payload, request);

  return withPlatformDb(async (tx) => {
    const { id } = await tx.organization.findUniqueOrThrow({
      where: { slug },
      select: { id: true },
    });
    await tx.platformJob.updateMany({
      where: {
        organizationId: id,
        requestedById: actor.id,
        type: 'PROVISION_SHARED',
        status: 'QUEUED',
      },
      data: { status: 'CANCELLED' },
    });
    return id;
  });
}

describeIfDatabase('pharmacy shop provisioning on PostgreSQL', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(testUrl!);
    const target = new URL(testUrl!);
    const database = target.pathname.slice(1);
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      !/(?:^|[_-])(test|e2e|disposable)(?:[_-]|$)/i.test(database) ||
      ['host', 'hostaddr', 'dbname', 'database'].some((param) => target.searchParams.has(param))
    ) {
      throw new Error('Pharmacy shop provisioning requires a disposable loopback database.');
    }
    vi.stubEnv('DATABASE_URL', testUrl);
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    await withPlatformDb(async (tx) => {
      const [connection] = await tx.$queryRaw<Array<{ database: string; restricted: boolean }>>`
        SELECT current_database() AS database,
               NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole) AS restricted
        FROM pg_roles WHERE rolname = current_user
      `;
      expect(connection).toEqual({ database, restricted: true });
      await tx.platformPackage.createMany({
        data: (['PHARMACY', 'AGENCY'] as const).map((vertical) => ({
          id: packages[vertical],
          key: packages[vertical],
          name: packages[vertical],
          vertical,
          active: true,
          defaultSeats: 5,
        })),
      });
    });
    return async () => db.$disconnect();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('isolates one dormant shop per pharmacy and preserves it on a duplicate slug', async () => {
    const slug = `shop-first-${suffix}`;
    const first = await createOrganization(slug, 'PHARMACY');
    const second = await createOrganization(`shop-second-${suffix}`, 'PHARMACY');
    const agency = await createOrganization(`shop-control-${suffix}`, 'AGENCY');

    // Ask for all three fixture IDs in every scope so only RLS can hide the other rows.
    const where = { organizationId: { in: [first, second, agency] } };
    const visibleShops = (organizationId: string) =>
      withTenantDb(
        organizationId,
        (tx) =>
          tx.pharmacyShop.findMany({
            where,
            select: { organizationId: true, enabled: true, shopKey: true, createdAt: true },
          }),
        { skipDrain: true }
      );
    const firstShops = await visibleShops(first);
    const secondShops = await visibleShops(second);
    for (const [organizationId, shops] of [
      [first, firstShops],
      [second, secondShops],
    ] as const) {
      expect(shops).toEqual([
        {
          organizationId,
          enabled: false,
          shopKey: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          ),
          createdAt: expect.any(Date),
        },
      ]);
    }
    expect(firstShops[0]!.shopKey).not.toBe(secondShops[0]!.shopKey);
    expect(await visibleShops(agency)).toEqual([]);
    expect(await withPlatformDb((tx) => tx.pharmacyShop.count({ where }))).toBe(0);

    await expect(createOrganization(slug, 'PHARMACY')).rejects.toMatchObject({
      status: 409,
      message: 'That organization slug is already taken.',
    });
    expect(await visibleShops(first)).toEqual(firstShops);
  }, 30_000);
});
