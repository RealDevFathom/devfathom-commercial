// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { confirmDrapRecall, ingestDrapNotice } from './drap-monitoring';
import { enrollPharmacyCounter } from './offline-devices';
import { offlinePreparationPlan } from './offline-preparation';
import { grantDeviceLotQuota } from './offline-quotas';
import { receiveLot } from './stock-ledger';

// Exercise the counter hold path using the same business switch as the stock hold suite.
vi.mock('./offline-cash-selling', () => ({ counterSetAsidesInForce: async () => true }));

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const organizationId = `recall-test-${randomUUID()}`;
const actorId = randomUUID();
const scope = { organizationId, actorId };
const receivedAt = new Date('2026-01-01');
const expiresAt = new Date('2099-01-01');

function branchSetting(db: ScopedDb) {
  return db.$queryRaw<
    { branchId: string | null }[]
  >`SELECT current_setting('app.current_branch_id', true) AS "branchId"`;
}

async function stockBranch(
  db: ScopedDb,
  code: string,
  manufacturingBatchId: string,
  packLevelId: string
) {
  const branch = await db.pharmacyBranch.create({
    data: { code, name: code, addressLine: '1 Test Road', city: 'Test City', provinceCode: 'PB' },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { branchId: branch.id, code: 'SHELF', name: 'Synthetic shelf', kind: 'STORE' },
  });
  const { lot } = await receiveLot(
    db,
    { ...scope, branchId: branch.id },
    {
      manufacturingBatchId,
      packLevelId,
      stockLocationId: location.id,
      unitsPerPack: 1,
      supplierName: 'Synthetic supplier',
      supplierInvoiceRef: code,
      unitCostMinor: 10,
      printedMrpMinor: 100,
      receivedAt,
      receivedExpiresAt: expiresAt,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 12,
      idempotencyKey: randomUUID(),
    }
  );
  return { branchId: branch.id, inventoryLotId: lot.id, stockLocationId: location.id };
}

describe.skipIf(!runtimeUrl)('branch scope while reading counter stock', () => {
  let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  beforeAll(async () => {
    const url = new URL(runtimeUrl!);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !/(^|[_-])(test|e2e|tmp|disposable)($|[_-])/i.test(url.pathname.slice(1)) ||
      [...url.searchParams.keys()].some((key) =>
        ['host', 'hostaddr', 'port', 'dbname', 'db', 'database', 'service'].includes(
          key.toLowerCase()
        )
      )
    ) {
      throw new Error('Recall fixtures require a local disposable PostgreSQL database.');
    }
    vi.stubEnv('DATABASE_URL', runtimeUrl);
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: organizationId,
          displayName: organizationId,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        },
      })
    );
  });

  it('quarantines one batch in both branches, releases the first counter hold and restores the caller scope', async () => {
    await withTenantDb(
      organizationId,
      async (db) => {
        await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
        await db.user.create({
          data: {
            id: actorId,
            name: 'Test manager',
            email: `${actorId}@example.test`,
            department: 'PHARMACY',
            title: 'Manager',
            status: 'ACTIVE',
          },
        });
        const registration = randomUUID();
        const medicine = await db.medicine.create({
          data: {
            productName: 'Synthetic tablet',
            productFamily: 'PHARMACEUTICAL',
            drapRegistrationNumber: registration,
            saleable: true,
            otc: true,
            presentations: { create: { presentation: 'Tablet', dosageForm: 'TABLET' } },
          },
          include: { presentations: true },
        });
        const pack = await db.packLevel.create({
          data: {
            presentationId: medicine.presentations[0]!.id,
            versionGroupId: randomUUID(),
            version: 1,
            effectiveFrom: receivedAt,
            level: 'UNIT',
            unitsPerParent: 1,
          },
        });
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            medicineId: medicine.id,
            batchNumber: 'RECALL',
            expiresAt,
            expiryPrecision: 'DAY',
          },
        });
        const first = await stockBranch(db, 'FIRST', batch.id, pack.id);
        const second = await stockBranch(db, 'SECOND', batch.id, pack.id);
        const firstScope = { ...scope, branchId: first.branchId };
        const { device } = await enrollPharmacyCounter(db, firstScope, { name: 'First counter' });
        const quota = await grantDeviceLotQuota(db, firstScope, {
          ...first,
          deviceId: device.id,
          units: 4,
        });
        const draft = await ingestDrapNotice(db, scope, 'MANUAL', {
          kind: 'RECALL',
          sourceReference: randomUUID(),
          drapRegistrationNumber: registration,
          batchNumbers: ['RECALL'],
          reason: 'Synthetic batch recall',
        });
        // PostgreSQL represents a cleared transaction-local custom setting as the empty string.
        await db.$queryRaw`SELECT set_config('app.current_branch_id', '', true)`;
        const before = await branchSetting(db);
        expect(before).toEqual([{ branchId: '' }]);
        const confirmed = await confirmDrapRecall(db, scope, draft.id);
        expect(confirmed.reviewStatus).toBe('CONFIRMED');
        expect(await branchSetting(db)).toEqual(before);
        const quarantined = await db.pharmacyStockBalance.findMany({
          where: { lot: { manufacturingBatchId: batch.id }, disposition: 'QUARANTINE' },
          select: {
            branchId: true,
            inventoryLotId: true,
            stockLocationId: true,
            onHandUnits: true,
          },
        });
        expect(quarantined).toHaveLength(2);
        expect(quarantined).toEqual(
          expect.arrayContaining([
            { ...first, onHandUnits: 12 },
            { ...second, onHandUnits: 12 },
          ])
        );
        const released = await db.pharmacyDeviceLotQuota.findUniqueOrThrow({
          where: { id: quota.id },
        });
        expect(released.releasedAt).toBeInstanceOf(Date);
      },
      { skipDrain: true }
    );
  }, 30_000);

  it('preserves both an unset and a matching branch during offline preparation', async () => {
    await withTenantDb(
      organizationId,
      async (db) => {
        const branchId = randomUUID();
        for (const previous of ['', branchId]) {
          await db.$queryRaw`SELECT set_config('app.current_branch_id', ${previous}, true)`;
          const before = await branchSetting(db);
          await offlinePreparationPlan(
            db,
            { organizationId, branchId },
            { deviceId: randomUUID(), now: receivedAt }
          );
          expect(await branchSetting(db)).toEqual(before);
        }
      },
      { skipDrain: true }
    );
  });
});
