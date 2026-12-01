// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('@/lib/pharmacy/migration/starter-package', () => ({
  default: Array.from({ length: 251 }, (_, i) => ({
    fieldSource: 'starter',
    sourceId: String(i).padStart(4, '0'),
    legacyCode: i === 249 || i === 250 ? 'QA-shared-code' : 'QA-' + i,
    name: i === 1 ? 'QA archived medicine' : 'QA catalogue ' + i,
    active: i !== 1,
    controlled: i === 0,
    narcoticsClass: i === 0 || i === 2,
    packSize: 12,
    verifiedGeneric: 'QA generic',
    manufacturerLabel: 'QA manufacturer',
  })),
}));

async function linkAbuzarMedicine(
  db: ScopedDb,
  provenance: { batchId: string; editId: string; createdById: string },
  medicineId: string,
  sourceKey: string,
  rowNumber: number
) {
  const row = await db.pharmacyMigrationRow.create({
    data: {
      batchId: provenance.batchId,
      sourceKey,
      rowNumber,
      rawPayload: {},
      targetModelKey: 'medicine',
    },
  });
  await db.pharmacyStagedMedicineLink.create({
    data: { ...provenance, medicineId, sourceKey, rowId: row.id },
  });
}

async function snapshot(db: ScopedDb) {
  const tables = [
    await db.medicine.findMany({ orderBy: { id: 'asc' } }),
    await db.presentation.findMany({ orderBy: { id: 'asc' } }),
    await db.packLevel.findMany({ orderBy: { id: 'asc' } }),
    await db.medicineAlias.findMany({ orderBy: { id: 'asc' } }),
    await db.pharmacyStarterIdentity.findMany({ orderBy: { sourceId: 'asc' } }),
    await db.pharmacyStarterConflict.findMany({ orderBy: [{ sourceId: 'asc' }, { field: 'asc' }] }),
    await db.pharmacyStarterImport.findMany(),
    await db.auditLog.findMany({ orderBy: { id: 'asc' } }),
  ];
  return {
    counts: tables.map((rows) => rows.length),
    checksum: createHash('sha256').update(JSON.stringify(tables)).digest('hex'),
  };
}

describe.runIf(process.env.TEST_DATABASE_URL)('starter load in disposable PostgreSQL', () => {
  it(
    'resumes across transactions, keeps edited values, isolates stock and prices, and replays with identical counts and checksum',
    { timeout: 120000 },
    async () => {
      const url = process.env.TEST_DATABASE_URL!;
      assertDisposableRlsDatabase(url);
      if (!/[_-](test|disposable)(?:$|[_-])/.test(new URL(url).pathname))
        throw new Error('Disposable test database required.');
      vi.stubEnv('DATABASE_URL', url);
      const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
      const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
      await assertRlsEnforcingRole(withPlatformDb);
      const { enqueueStarterImport } = await import('@/lib/pharmacy/migration/starter-queue');
      const { loadStarterBatch } = await import('@/lib/pharmacy/migration/starter-loader');
      const a = randomUUID(),
        b = randomUUID();
      for (const id of [a, b]) {
        await withPlatformDb(async (db) => {
          await db.organization.create({
            data: { id, slug: id, displayName: id, legalName: id, vertical: 'PHARMACY' },
          });
          await enqueueStarterImport(db, id);
        });
      }
      await expect(
        withTenantDb(a, async (db) => {
          await loadStarterBatch(db, a);
          await db.pharmacyStarterImport.update({
            where: { organizationId: a },
            data: { catalogueHash: 'different-synthetic-release' },
          });
          expect(await loadStarterBatch(db, a)).toBe(0);
          const paused = await db.pharmacyStarterImport.findUniqueOrThrow({
            where: { organizationId: a },
          });
          expect(paused.pausedForHash).toMatch(/^[a-f0-9]{64}$/);
          expect(paused.processed).toBe(250);
          throw new Error('Rollback verified release pause');
        })
      ).rejects.toThrow('Rollback verified release pause');
      const { existing, provenance } = await withTenantDb(b, async (db) => {
        const row = await db.medicine.create({
          data: {
            productName: 'QA local edit',
            manufacturer: 'QA local label',
            productFamily: 'PHARMACEUTICAL',
            saleable: false,
            aliases: { create: { type: 'LEGACY_CODE', value: 'QA-0', normalizedValue: 'qa0' } },
            presentations: {
              create: {
                presentation: 'QA local pack',
                packLevels: {
                  create: {
                    level: 'BOX',
                    versionGroupId: randomUUID(),
                    version: 1,
                    unitsPerParent: 20,
                    effectiveFrom: new Date(),
                  },
                },
              },
            },
          },
          include: { presentations: { include: { packLevels: true } } },
        });
        await seedDepartments(db, [b], ['QA']);
        const actor = await db.user.create({
          data: { name: 'QA importer', email: b + '@example.test', department: 'QA', title: 'QA' },
        });
        const edit = await db.pharmacyCatalogueEdit.create({
          data: {
            editorId: actor.id,
            operation: 'createStagedMedicines',
            expectedUpdatedAt: new Date(),
            changes: {},
          },
        });
        const source = await db.pharmacyMigrationSource.create({
          data: {
            kind: 'ABUZAR',
            fileName: 'synthetic.csv',
            byteSize: BigInt(0),
            contentHash: '0'.repeat(64),
          },
        });
        const batch = await db.pharmacyMigrationBatch.create({
          data: { sourceId: source.id, label: 'QA catalogue', profilerVersion: 'QA' },
        });
        const provenance = { batchId: batch.id, editId: edit.id, createdById: actor.id };
        return { existing: row, provenance };
      });
      // Keep coverage for unbound, exact legacy-code aliases before adding native import links.
      await expect(
        withTenantDb(b, async (db) => {
          await loadStarterBatch(db, b);
          const identity = await db.pharmacyStarterIdentity.findFirstOrThrow({
            where: { sourceId: '0000' },
          });
          expect(identity.medicineId).toBe(existing.id);
          throw new Error('Rollback synthetic alias-only match');
        })
      ).rejects.toThrow('Rollback synthetic alias-only match');
      await withTenantDb(b, (db) =>
        linkAbuzarMedicine(db, provenance, existing.id, 'abuzar-item:0000', 1)
      );
      // A literal ICode and its canonical namespaced key must agree on the existing medicine.
      await expect(
        withTenantDb(b, async (db) => {
          const other = await db.medicine.create({
            data: { productName: 'QA ambiguous identity', productFamily: 'PHARMACEUTICAL' },
          });
          await linkAbuzarMedicine(db, provenance, other.id, '0000', 2);
          expect(await loadStarterBatch(db, b)).toBe(250);
          expect(
            await db.pharmacyStarterPlacementFailure.findUniqueOrThrow({
              where: { organizationId_sourceId: { organizationId: b, sourceId: '0000' } },
            })
          ).toMatchObject({ reason: 'Ambiguous source identity' });
          expect(await db.pharmacyStarterIdentity.count()).toBe(249);
          expect(await loadStarterBatch(db, b)).toBe(1);
          const { starterHistory } = await import('@/lib/pharmacy/migration/starter-history');
          const history = await starterHistory(db, b, 'conflicts', 1);
          expect(history.run).toMatchObject({
            processed: 251,
            added: 250,
            matched: 0,
            unplaced: 1,
          });
          expect(history.rows).toContainEqual({
            sourceId: '0000',
            productName: 'Ambiguous source identity',
            field: 'placement',
            existingValue: null,
            starterValue: null,
          });
          throw new Error('Rollback verified ambiguity');
        })
      ).rejects.toThrow('Rollback verified ambiguity');
      await expect(
        withTenantDb(b, async (db) => {
          await linkAbuzarMedicine(db, provenance, existing.id, 'abuzar-item:0001', 3);
          for (const name of ['QA first', 'QA second'])
            await db.medicine.create({
              data: {
                productName: name,
                productFamily: 'PHARMACEUTICAL',
                aliases: { create: { type: 'LEGACY_CODE', value: 'QA-4', normalizedValue: 'qa4' } },
              },
            });
          expect(await loadStarterBatch(db, b)).toBe(250);
          expect(await loadStarterBatch(db, b)).toBe(1);
          expect(
            await db.pharmacyStarterPlacementFailure.findMany({
              select: { sourceId: true, reason: true },
              orderBy: { sourceId: 'asc' },
            })
          ).toEqual([
            { sourceId: '0000', reason: 'Multiple source identities for one medicine' },
            { sourceId: '0001', reason: 'Multiple source identities for one medicine' },
            { sourceId: '0004', reason: 'Ambiguous legacy code' },
          ]);
          expect(await db.pharmacyStarterImport.findFirstOrThrow()).toMatchObject({
            unplaced: 3,
            processed: 251,
          });
          throw new Error('Rollback simulated conflicts');
        })
      ).rejects.toThrow('Rollback simulated conflicts');
      for (const id of [a, b]) {
        await expect(
          withTenantDb(id, async (db) => {
            await loadStarterBatch(db, id);
            throw new Error('Synthetic interruption before commit');
          })
        ).rejects.toThrow('Synthetic interruption before commit');
        expect(await withTenantDb(id, (db) => db.pharmacyStarterIdentity.count())).toBe(0);
        await withTenantDb(id, (db) => loadStarterBatch(db, id));
        expect(await withTenantDb(id, (db) => db.pharmacyStarterIdentity.count())).toBe(250);
        await withTenantDb(id, (db) => loadStarterBatch(db, id));
        const before = await withTenantDb(id, snapshot);
        expect(before.counts.slice(0, 3)).toEqual([251, 251, 251]);
        expect(before.counts[4]).toBe(251);
        expect(
          await withTenantDb(id, (db) =>
            db.medicineAlias.count({ where: { value: 'QA-shared-code' } })
          )
        ).toBe(2);
        await withPlatformDb((db) => enqueueStarterImport(db, id));
        await withTenantDb(id, (db) => loadStarterBatch(db, id));
        expect(await withTenantDb(id, snapshot)).toEqual(before);
      }
      await withTenantDb(b, async (db) => {
        expect(
          await db.pharmacyStarterIdentity.findFirstOrThrow({ where: { sourceId: '0000' } })
        ).toMatchObject({
          medicineId: existing.id,
        });
        expect(await db.medicine.findUnique({ where: { id: existing.id } })).toMatchObject({
          productName: 'QA local edit',
          manufacturer: 'QA local label',
          saleable: false,
          controlled: true,
        });
        expect(
          await db.pharmacyStarterConflict.findMany({
            orderBy: { field: 'asc' },
            select: { field: true, existingValue: true, starterValue: true },
          })
        ).toEqual([
          { field: 'active', existingValue: 'false', starterValue: 'true' },
          { field: 'controlled', existingValue: 'false', starterValue: 'true' },
          { field: 'packSize', existingValue: '20', starterValue: '12' },
        ]);
        expect(await db.pharmacyStarterIdentity.count({ where: { narcoticsReview: true } })).toBe(
          2
        );
        expect(
          await db.auditLog.count({
            where: { action: 'pharmacy.starterCatalogue.controlledRaised' },
          })
        ).toBe(1);
        expect(
          await db.auditLog.count({ where: { action: 'pharmacy.starterCatalogue.started' } })
        ).toBe(1);
        expect(await db.pharmacyStarterImport.findFirstOrThrow()).toMatchObject({
          controlledRaised: 1,
          unplaced: 0,
        });
        expect(
          await db.medicine.findFirstOrThrow({ where: { productName: 'QA catalogue 2' } })
        ).toMatchObject({ controlled: false });
        const { starterHistory } = await import('@/lib/pharmacy/migration/starter-history');
        const review = await starterHistory(db, b, 'narcotics', 1);
        expect(review.rows.map((r) => [r.sourceId, r.field])).toEqual([
          ['0000', 'controlledRaise'],
          ['0002', 'narcoticsClassification'],
        ]);
        const { createStagedMedicinesChunk } =
          await import('@/lib/pharmacy/migration/staged-creation');
        await db.pharmacyMigrationRow.createMany({
          data: [
            { sourceKey: 'synthetic-file:89', rawPayload: { ICode: '0004' }, rowNumber: 12 },
            { sourceKey: 'synthetic-file:90', rawPayload: { CustomICode: 'QA-5' }, rowNumber: 13 },
            { sourceKey: 'abuzar-item:0002', rawPayload: {}, rowNumber: 10 },
            {
              sourceKey: 'synthetic-file:88',
              rawPayload: { 'Legacy Code': 'QA-3' },
              rowNumber: 11,
            },
          ].map((r) => ({
            ...r,
            batchId: provenance.batchId,
            productName: 'Synthetic staged name',
            targetModelKey: 'med.product',
          })),
        });
        await createStagedMedicinesChunk(
          db,
          { organizationId: b, actorId: provenance.createdById },
          { ...provenance, editorId: provenance.createdById, reviewerId: provenance.createdById }
        );
        expect(await db.medicine.count()).toBe(251);
        expect(
          await db.pharmacyStagedMedicineLink.count({
            where: {
              outcome: 'MATCHED',
              sourceKey: {
                in: [
                  'abuzar-item:0002',
                  'synthetic-file:88',
                  'synthetic-file:89',
                  'synthetic-file:90',
                ],
              },
            },
          })
        ).toBe(4);
        const pack = existing.presentations[0]!.packLevels[0]!;
        const branch = await db.pharmacyBranch.create({
          data: {
            code: 'MAIN',
            name: 'QA branch',
            addressLine: 'QA',
            city: 'QA',
            provinceCode: 'PB',
          },
        });
        expect(
          await db.medicine.findFirstOrThrow({ where: { productName: 'QA archived medicine' } })
        ).toMatchObject({ saleable: false });
        const { searchCounterCatalog } = await import('@/lib/pharmacy/counter');
        const scope = { organizationId: b, branchId: branch.id };
        const inactive = await searchCounterCatalog(db, scope, { query: 'QA archived medicine' });
        expect(inactive.rows).toEqual([]);
        const active = await searchCounterCatalog(db, scope, { query: 'QA catalogue 248' });
        expect(active.rows).toHaveLength(1);
        expect(active.rows[0]).toMatchObject({
          displayName: 'QA catalogue 248',
          onHandUnits: 0,
          printedMrpMinor: null,
        });
        const batch = await db.pharmacyManufacturingBatch.create({
          data: { medicineId: existing.id, batchNumber: 'QA', expiresAt: new Date('2031-01-01') },
        });
        await db.medicinePackMrp.create({
          data: { packLevelId: pack.id, batchReference: 'QA', printedMrpMinor: 580 },
        });
        const location = await db.pharmacyStockLocation.create({
          data: { branchId: branch.id, code: 'QA', name: 'QA stock', kind: 'STORE' },
        });
        const { receiveLot } = await import('@/lib/pharmacy/stock-ledger');
        const { lot } = await receiveLot(
          db,
          { organizationId: b, branchId: branch.id, actorId: 'qa-worker' },
          {
            stockLocationId: location.id,
            receivedAt: new Date(),
            quantityUnits: 60,
            idempotencyKey: randomUUID(),
            manufacturingBatchId: batch.id,
            packLevelId: pack.id,
            unitsPerPack: 20,
            supplierName: 'QA',
            supplierInvoiceRef: 'QA',
            unitCostMinor: 3,
            printedMrpMinor: 580,
            receivedExpiresAt: new Date('2031-01-01'),
            receivedExpiryPrecision: 'DAY',
          }
        );
        expect(
          await db.pharmacyStockBalance.count({
            where: { inventoryLotId: lot.id, onHandUnits: 60 },
          })
        ).toBe(1);
        expect(await db.pharmacyInventoryLot.findUnique({ where: { id: lot.id } })).toBeTruthy();
        expect(await db.medicinePackMrp.count()).toBe(1);
      });
      await withTenantDb(a, async (db) => {
        expect(await db.medicine.count({ where: { organizationId: b } })).toBe(0);
        expect(await db.medicinePackMrp.count()).toBe(0);
        expect(await db.pharmacyInventoryLot.count()).toBe(0);
        expect(await db.pharmacyStockBalance.count()).toBe(0);
        expect(await db.medicine.count({ where: { saleable: true } })).toBe(250);
        expect(await db.pharmacyStarterConflict.count()).toBe(0);
        expect(
          await db.auditLog.count({
            where: { action: 'pharmacy.starterCatalogue.loaded', actorType: 'SYSTEM' },
          })
        ).toBe(1);
      });
    }
  );
});
