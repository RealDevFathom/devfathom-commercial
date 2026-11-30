// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { allocateBranchReceiptNumbers } from './branch-receipt-sequence';
import {
  issueLeasedReceiptNumber,
  listReceiptLeases,
  reserveReceiptNumberBlock,
  type ReceiptLeaseScope,
} from './offline-receipt-leases';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const withDatabase = runtimeUrl ? describe : describe.skip;
const runId = randomUUID();
const business = `test-receipt-business-${runId}`;
const otherBusiness = `test-other-business-${runId}`;
const actorId = 'test-receipt-actor';

withDatabase('receipt leases under the restricted PostgreSQL role', () => {
  let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await assertRlsEnforcingRole(scoped.withPlatformDb);

    // Anchor synthetic tenants. Lease rows are append-only, so each run uses fresh IDs.
    await scoped.withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations
          (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
        FROM unnest(ARRAY[${business}::text, ${otherBusiness}::text]) AS id
      `
    );
  }, 180_000);

  async function counter(organizationId: string, revoked = false) {
    const branchId = `test-receipt-branch-${randomUUID()}`;
    const scope = { organizationId, branchId, actorId };
    const deviceId = await withTenantDb(organizationId, async (db) => {
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId,
          code: branchId,
          name: 'Synthetic receipt branch',
          addressLine: '1 Synthetic Road',
          city: 'Test City',
          provinceCode: 'PB',
        },
      });
      const device = await db.pharmacyRegisteredDevice.create({
        data: {
          organizationId,
          branchId,
          name: 'Synthetic counter',
          deviceSecretHash: randomUUID().replaceAll('-', '').repeat(2),
          enrolledByActorId: actorId,
          ...(revoked ? { status: 'REVOKED', revokedAt: new Date('2026-10-01T00:00:00Z') } : {}),
        },
        select: { id: true },
      });
      return device.id;
    });
    return { scope, deviceId };
  }

  function reserve(scope: ReceiptLeaseScope, deviceId: string, size: number) {
    return withTenantDb(scope.organizationId, (db) =>
      reserveReceiptNumberBlock(db, scope, { deviceId, size })
    );
  }

  it('uses the shared sequence, issues the oldest block first and persists the exhausted cursor', async () => {
    const { scope, deviceId } = await counter(business);
    const first = await reserve(scope, deviceId, 2);
    const online = await withTenantDb(business, (db) => allocateBranchReceiptNumbers(db, scope, 1));
    const second = await reserve(scope, deviceId, 1);

    expect(first).toMatchObject({ deviceId, blockStart: 1, blockEnd: 2, nextNumber: 1 });
    expect(online).toBe(3);
    expect(second).toMatchObject({ deviceId, blockStart: 4, blockEnd: 4, nextNumber: 4 });

    const issue = () =>
      withTenantDb(business, (db) => issueLeasedReceiptNumber(db, scope, deviceId));
    const concurrent = await Promise.all([issue(), issue()]);
    expect(concurrent.sort((a, b) => a.receiptNumber - b.receiptNumber)).toEqual([
      { leaseId: first.id, receiptNumber: 1 },
      { leaseId: first.id, receiptNumber: 2 },
    ]);
    await expect(issue()).resolves.toEqual({ leaseId: second.id, receiptNumber: 4 });
    await expect(issue()).rejects.toMatchObject({ reason: 'LEASE_EXHAUSTED' });
    await expect(
      withTenantDb(business, (db) => listReceiptLeases(db, scope, deviceId))
    ).resolves.toEqual([
      { ...first, nextNumber: 3 },
      { ...second, nextNumber: 5 },
    ]);
  });

  it('refuses unknown, empty or revoked counters without drawing any branch numbers', async () => {
    const { scope, deviceId } = await counter(business, true);
    for (const unusableId of ['', 'test-missing-device', deviceId]) {
      await expect(reserve(scope, unusableId, 1)).rejects.toMatchObject({
        reason: 'DEVICE_NOT_USABLE',
      });
    }
    await expect(
      withTenantDb(business, (db) => allocateBranchReceiptNumbers(db, scope, 1))
    ).resolves.toBe(1);
  });

  it('isolates lease lookup, issuance and reservation by branch and business', async () => {
    const { scope, deviceId } = await counter(business);
    const sibling = await counter(business);
    const foreign = await counter(otherBusiness);
    const reserved = await reserve(scope, deviceId, 1_000);
    expect(reserved).toMatchObject({ blockStart: 1, blockEnd: 1_000, nextNumber: 1 });

    for (const wrongScope of [sibling.scope, foreign.scope]) {
      await expect(reserve(wrongScope, deviceId, 1)).rejects.toMatchObject({
        reason: 'DEVICE_NOT_USABLE',
      });
      await expect(
        withTenantDb(wrongScope.organizationId, (db) => listReceiptLeases(db, wrongScope, deviceId))
      ).resolves.toEqual([]);
      await expect(
        withTenantDb(wrongScope.organizationId, (db) =>
          issueLeasedReceiptNumber(db, wrongScope, deviceId)
        )
      ).rejects.toMatchObject({ reason: 'LEASE_EXHAUSTED' });
    }

    // Even the exact original lease predicates cannot read across the RLS tenant boundary.
    await expect(
      withTenantDb(otherBusiness, (db) => listReceiptLeases(db, scope, deviceId))
    ).resolves.toEqual([]);
    await expect(
      withTenantDb(business, (db) => listReceiptLeases(db, scope, deviceId))
    ).resolves.toEqual([reserved]);
  });
});
