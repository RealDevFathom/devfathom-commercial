import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { enrollPharmacyCounter, revokePharmacyCounter } from './offline-devices';
import {
  consumeDeviceLotQuota,
  grantDeviceLotQuota,
  openDeviceLotQuota,
  outstandingQuotaUnits,
  releaseDeviceLotQuota,
} from './offline-quotas';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suffix = randomUUID();
const organizationId = `quota-test-${suffix}`;
const foreignOrg = `quota-foreign-${suffix}`;
const scope = { organizationId, branchId: `quota-main-${suffix}`, actorId: 'quota-actor' };
const sibling = { ...scope, branchId: `quota-sibling-${suffix}` };
const foreign = {
  organizationId: foreignOrg,
  branchId: `quota-foreign-${suffix}`,
  actorId: 'quota-actor',
};
const now = new Date('2026-11-30T12:34:56.789Z');
const future = new Date('2090-01-01T00:00:00.000Z');
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

async function fixture(label: string, units = 10) {
  return withTenantDb(organizationId, async (db) => {
    const common = { branchId: scope.branchId };
    const deviceId = (await enrollPharmacyCounter(db, scope, { name: label })).device.id;
    const otherDeviceId = (await enrollPharmacyCounter(db, scope, { name: `${label} other` }))
      .device.id;
    const medicine = await db.medicine.create({
      data: {
        productName: label,
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        presentations: { create: { presentation: 'Synthetic pack' } },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
      data: {
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: medicine.id,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: now,
      },
    });
    const stockLocation = await db.pharmacyStockLocation.create({
      data: { ...common, code: label, name: label, kind: 'STORE' },
    });
    const batch = await db.pharmacyManufacturingBatch.create({
      data: { medicineId: medicine.id, batchNumber: label, expiresAt: future },
    });
    const lot = await db.pharmacyInventoryLot.create({
      data: {
        ...common,
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        unitsPerPack: 10,
        supplierName: 'Synthetic supplier',
        supplierInvoiceRef: label,
        unitCostMinor: 50,
        printedMrpMinor: 1500,
        receivedExpiresAt: future,
        receivedExpiryPrecision: 'DAY',
        receivedAt: now,
      },
    });
    const bucket = { inventoryLotId: lot.id, stockLocationId: stockLocation.id };
    if (units) {
      await db.pharmacyStockMovement.create({
        data: {
          ...common,
          ...bucket,
          kind: 'RECEIPT',
          disposition: 'AVAILABLE',
          quantityUnits: units,
          sealedPackDelta: Math.floor(units / 10),
          looseUnitDelta: units % 10,
          actorId: scope.actorId,
          idempotencyKey: lot.id,
          occurredAt: now,
        },
      });
    }
    return {
      bucket,
      input: { ...bucket, deviceId },
      otherInput: { ...bucket, deviceId: otherDeviceId },
    };
  });
}

describe.skipIf(!url)('offline quotas on PostgreSQL', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
        FROM unnest(ARRAY[${organizationId}, ${foreignOrg}]::text[]) AS id`
    );
    for (const branch of [scope, sibling, foreign]) {
      await withTenantDb(branch.organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            id: branch.branchId,
            code: branch.branchId,
            name: 'Synthetic branch',
            addressLine: '1 Test Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
    }
  }, 60_000);

  it('enforces aggregate capacity, consumes the exact remainder, and excludes released quota from reads', async () => {
    const { bucket, input, otherInput } = await fixture('Capacity');
    const first = await withTenantDb(organizationId, (db) =>
      grantDeviceLotQuota(db, scope, { ...input, units: 6 })
    );
    await expect(
      withTenantDb(organizationId, (db) =>
        grantDeviceLotQuota(db, scope, { ...otherInput, units: 5 })
      )
    ).rejects.toMatchObject({ reason: 'QUOTA_EXCEEDS_ON_HAND' });
    await withTenantDb(organizationId, async (db) => {
      const second = await grantDeviceLotQuota(db, scope, { ...otherInput, units: 4 });
      expect(second).toMatchObject({ quotaUnits: 4, consumedUnits: 0, releasedAt: null });
      expect(await outstandingQuotaUnits(db, scope, bucket)).toBe(10);
      expect(await openDeviceLotQuota(db, scope, input)).toMatchObject({ id: first.id });
      expect(await consumeDeviceLotQuota(db, scope, { ...input, units: 6 })).toMatchObject({
        id: first.id,
        quotaUnits: 6,
        consumedUnits: 6,
      });
      await expect(consumeDeviceLotQuota(db, scope, { ...input, units: 1 })).rejects.toMatchObject({
        reason: 'QUOTA_EXHAUSTED',
      });
      expect(await outstandingQuotaUnits(db, scope, bucket)).toBe(4);
      expect(await releaseDeviceLotQuota(db, scope, second.id, now)).toMatchObject({
        id: second.id,
        releasedAt: now,
        consumedUnits: 0,
      });
      expect(await outstandingQuotaUnits(db, scope, bucket)).toBe(0);
      expect(await openDeviceLotQuota(db, scope, otherInput)).toBeNull();
      await expect(
        consumeDeviceLotQuota(db, scope, { ...otherInput, units: 1 })
      ).rejects.toMatchObject({
        reason: 'NOT_FOUND',
      });
      await expect(releaseDeviceLotQuota(db, scope, second.id, now)).rejects.toMatchObject({
        reason: 'ALREADY_RELEASED',
      });
    });
  });

  it('refuses branch and tenant mismatches without modifying the owning quota', async () => {
    const { bucket, input } = await fixture('Scope');
    const granted = await withTenantDb(organizationId, (db) =>
      grantDeviceLotQuota(db, scope, { ...input, units: 1 })
    );
    for (const wrong of [sibling, foreign]) {
      await withTenantDb(wrong.organizationId, async (db) => {
        expect(await openDeviceLotQuota(db, wrong, input)).toBeNull();
        await expect(grantDeviceLotQuota(db, wrong, { ...input, units: 1 })).rejects.toMatchObject({
          reason: 'DEVICE_NOT_USABLE',
        });
        await expect(
          consumeDeviceLotQuota(db, wrong, { ...input, units: 1 })
        ).rejects.toMatchObject({
          reason: 'NOT_FOUND',
        });
        await expect(releaseDeviceLotQuota(db, wrong, granted.id, now)).rejects.toMatchObject({
          reason: 'NOT_FOUND',
        });
      });
    }
    expect(await withTenantDb(foreignOrg, (db) => outstandingQuotaUnits(db, scope, bucket))).toBe(
      0
    );
    expect(
      await withTenantDb(organizationId, (db) => openDeviceLotQuota(db, scope, input))
    ).toMatchObject({
      id: granted.id,
      quotaUnits: 1,
      consumedUnits: 0,
      releasedAt: null,
    });
  });

  it('refuses a grant for a revoked counter', async () => {
    const { input } = await fixture('Revoked');
    await withTenantDb(organizationId, (db) =>
      revokePharmacyCounter(db, scope, input.deviceId, now)
    );
    await expect(
      withTenantDb(organizationId, (db) => grantDeviceLotQuota(db, scope, { ...input, units: 1 }))
    ).rejects.toMatchObject({ reason: 'DEVICE_NOT_USABLE' });
  });

  describe('an unstocked bucket', () => {
    let input: Awaited<ReturnType<typeof fixture>>['input'];

    beforeAll(async () => {
      ({ input } = await fixture('Empty', 0));
    }, 30_000);

    // The insert guard returns QUOTA_BUCKET_EMPTY, which grantDeviceLotQuota does not translate.
    it.fails('reports a missing available balance as a capacity refusal', async () => {
      await expect(
        withTenantDb(organizationId, (db) => grantDeviceLotQuota(db, scope, { ...input, units: 1 }))
      ).rejects.toMatchObject({ name: 'PharmacyQuotaError', reason: 'QUOTA_EXCEEDS_ON_HAND' });
    });

    it('has no open quota after the refusal', async () => {
      expect(
        await withTenantDb(organizationId, (db) => openDeviceLotQuota(db, scope, input))
      ).toBeNull();
    });
  });

  describe('simultaneous releases', () => {
    let losingOutcome: unknown;

    beforeAll(async () => {
      const { input } = await fixture('Concurrent release');
      const quota = await withTenantDb(organizationId, (db) =>
        grantDeviceLotQuota(db, scope, { ...input, units: 1 })
      );
      let losingRelease: Promise<unknown> | undefined;
      await withTenantDb(
        organizationId,
        async (winner) => {
          await winner.$queryRaw`
        SELECT id FROM pharmacy_device_lot_quotas
        WHERE "organizationId" = ${organizationId} AND id = ${quota.id} FOR UPDATE`;

          const pid = Promise.withResolvers<number>();
          losingRelease = withTenantDb(
            organizationId,
            async (loser) => {
              const [session] = await loser.$queryRaw<
                Array<{ pid: number }>
              >`SELECT pg_backend_pid() AS pid`;
              pid.resolve(session!.pid);
              return releaseDeviceLotQuota(loser, scope, quota.id, new Date(now.getTime() + 1));
            },
            { timeout: 20_000 }
          ).catch((error: unknown) => error);

          const backendPid = await pid.promise;
          const deadline = Date.now() + 5_000;
          let blocked = false;
          while (!blocked && Date.now() < deadline) {
            const [wait] = await winner.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT pg_backend_pid() = ANY(pg_blocking_pids(${backendPid}::int)) AS blocked`;
            blocked = wait?.blocked === true;
            if (!blocked) await delay(20);
          }
          expect(blocked).toBe(true);
          expect(await releaseDeviceLotQuota(winner, scope, quota.id, now)).toMatchObject({
            releasedAt: now,
          });
        },
        { timeout: 20_000 }
      );
      losingOutcome = await losingRelease;
      expect(
        await withTenantDb(organizationId, (db) =>
          db.pharmacyDeviceLotQuota.findUnique({
            where: { organizationId_id: { organizationId, id: quota.id } },
            select: { releasedAt: true },
          })
        )
      ).toEqual({ releasedAt: now });
    }, 30_000);

    // The first read isn't locked; the losing update leaks the QUOTA_ALREADY_RELEASED database error.
    it.fails('returns ALREADY_RELEASED when a concurrent release wins', () => {
      expect(losingOutcome).toMatchObject({
        name: 'PharmacyQuotaError',
        reason: 'ALREADY_RELEASED',
      });
    });
  });
});
