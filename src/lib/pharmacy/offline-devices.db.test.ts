import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import {
  enrollPharmacyCounter,
  resolvePharmacyCounterBySecret,
  revokePharmacyCounter,
  rotatePharmacyCounterSecret,
  touchPharmacyCounter,
} from './offline-devices';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const now = new Date('2026-10-31T18:04:12.345Z');
const later = new Date(now.getTime() + 1);
const suffix = randomUUID();
const org = `device-test-${suffix}`;
const otherOrg = `device-other-${suffix}`;
const scope = { organizationId: org, branchId: `main-${suffix}`, actorId: 'actor-test' };
const sibling = { ...scope, branchId: `sibling-${suffix}` };
const other = { ...scope, organizationId: otherOrg, branchId: `other-${suffix}` };
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

describe.skipIf(!url)('offline devices on PostgreSQL', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
        FROM unnest(ARRAY[${org}, ${otherOrg}]::text[]) AS id`
    );
    for (const { organizationId, branchId } of [scope, sibling, other]) {
      await withTenantDb(organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            id: branchId,
            organizationId,
            code: branchId,
            name: 'Synthetic branch',
            addressLine: '1 Test Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
    }
  }, 60_000);

  it('enforces both scopes and preserves the lifecycle on the owning branch', async () => {
    const { secret, device, transactionTime } = await withTenantDb(org, async (db) => {
      const [clock] = await db.$queryRaw<Array<{ transactionTime: Date }>>`
        SELECT (now() AT TIME ZONE 'UTC')::timestamp(3) AS "transactionTime"`;
      const enrolled = await enrollPharmacyCounter(db, scope, { name: '  Test counter  ' });
      return { ...enrolled, transactionTime: clock!.transactionTime };
    });
    expect(device).toMatchObject({
      name: 'Test counter',
      organizationId: org,
      branchId: scope.branchId,
    });
    expect(device.secretExpiresAt.getTime() - transactionTime.getTime()).toBe(30 * 86_400_000);

    expect(
      await withTenantDb(otherOrg, (db) => resolvePharmacyCounterBySecret(db, secret))
    ).toBeNull();
    for (const wrong of [sibling, other]) {
      await expect(
        withTenantDb(wrong.organizationId, (db) =>
          rotatePharmacyCounterSecret(db, wrong, device.id, device.deviceSecretHash, { now })
        )
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
      await expect(
        withTenantDb(wrong.organizationId, (db) => revokePharmacyCounter(db, wrong, device.id, now))
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    }

    await withTenantDb(org, (db) => touchPharmacyCounter(db, scope, device.id, now));
    expect(
      await withTenantDb(org, (db) => resolvePharmacyCounterBySecret(db, secret))
    ).toMatchObject({
      id: device.id,
      lastSeenAt: now,
      status: 'ACTIVE',
    });
    const rotated = await withTenantDb(org, (db) =>
      rotatePharmacyCounterSecret(db, scope, device.id, device.deviceSecretHash, { now })
    );
    expect(await withTenantDb(org, (db) => resolvePharmacyCounterBySecret(db, secret))).toBeNull();
    expect(rotated.device.secretExpiresAt).toEqual(new Date('2026-11-30T18:04:12.345Z'));
    await withTenantDb(org, (db) => revokePharmacyCounter(db, scope, device.id, now));
    expect(
      await withTenantDb(org, (db) => revokePharmacyCounter(db, scope, device.id, later))
    ).toMatchObject({ status: 'REVOKED', revokedAt: now });
    expect(
      await withTenantDb(org, (db) => resolvePharmacyCounterBySecret(db, rotated.secret))
    ).toMatchObject({ id: device.id, status: 'REVOKED', revokedAt: now });
  });

  it('refuses enrollment against a branch outside the tenant', async () => {
    await expect(
      withTenantDb(org, (db) =>
        enrollPharmacyCounter(db, { ...scope, branchId: other.branchId }, { name: 'Test counter' })
      )
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});
