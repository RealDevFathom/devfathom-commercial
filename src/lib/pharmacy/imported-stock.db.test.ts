// @vitest-environment node

import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const { resolveTenantActor, createTRPCContext } = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext }));

const url = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const org = `stock-test-${suffix}`;
const otherOrg = `stock-other-test-${suffix}`;
const batchId = `batch-a-${suffix}`;
const sourceId = `source-${suffix}`;
const preciseQty = ' +9007199254740993.000000000000000001 ';
const nonbreakingQty = '\u00a01.00\u00a0';

let readImportedStock: typeof import('./imported-stock').readImportedStock;
let createTenantDb: typeof import('@/lib/tenancy/scoped-db').createTenantDb;

function asBusiness(organizationId: string) {
  const organization = { id: organizationId };
  const session = { user: { id: 'user-' + organizationId, organizationId, status: 'ACTIVE' } };
  resolveTenantActor.mockResolvedValue({ organization, session, support: null });
  createTRPCContext.mockResolvedValue({
    organization,
    session,
    entitlements: { organizationId, enabledModules: ['pharmacy-inventory'] },
    requestMeta: { ip: null },
    db: createTenantDb(organizationId),
  });
}

describe.skipIf(!url)(
  'imported stock SQL as the restricted runtime role',
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      if (!url) throw new Error('Set TEST_DATABASE_URL via the pharmacy database test runner.');
      process.env.DATABASE_URL = url;
      const scoped = await import('@/lib/tenancy/scoped-db');
      await assertRlsEnforcingRole(scoped.withPlatformDb);
      createTenantDb = scoped.createTenantDb;
      ({ readImportedStock } = await import('./imported-stock'));

      // Source and row evidence are immutable. Use unique, synthetic tenants in
      // the runner's disposable database instead of removing fixture evidence.
      await scoped.withPlatformDb(async (db) => {
        await db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "createdAt", "updatedAt")
        VALUES (${org}, ${org}, 'Synthetic imports A', 'Synthetic imports A', 'PHARMACY', 'ACTIVE', now(), now()),
               (${otherOrg}, ${otherOrg}, 'Synthetic imports B', 'Synthetic imports B', 'PHARMACY', 'ACTIVE', now(), now())
      `;
      });
      for (const organizationId of [org, otherOrg]) {
        await scoped.withTenantDb(organizationId, async (db) => {
          const userId = 'user-' + organizationId;
          await seedDepartments(db, [organizationId], ['LEADERSHIP']);
          await db.user.create({
            data: {
              organizationId,
              id: userId,
              name: 'Synthetic Reader',
              email: userId + '@example.invalid',
              role: 'EMPLOYEE',
              status: 'ACTIVE',
              title: 'Reader',
              department: 'LEADERSHIP',
            },
          });
          await db.userPermissionOverride.create({
            data: {
              organizationId,
              userId,
              capability: 'pharmacy:inventory',
              effect: 'ALLOW',
              reason: 'Synthetic inventory reader',
            },
          });
          const ownSourceId = organizationId === org ? sourceId : `other-${sourceId}`;
          const ownBatchId = organizationId === org ? batchId : `other-${batchId}`;
          await db.pharmacyMigrationSource.create({
            data: {
              id: ownSourceId,
              organizationId,
              kind: 'EXCEL_CSV',
              fileName: 'synthetic.csv',
              byteSize: BigInt(1),
              contentHash: suffix.replaceAll('-', '').repeat(2),
            },
          });
          await db.pharmacyMigrationBatch.create({
            data: {
              id: ownBatchId,
              organizationId,
              sourceId: ownSourceId,
              label: 'Synthetic profile',
              status: 'PROFILED',
              profiledAt: new Date('2026-01-01T00:00:00.000Z'),
              profilerVersion: 'test',
            },
          });
          if (organizationId === otherOrg) {
            await db.pharmacyMigrationRow.create({
              data: {
                organizationId,
                batchId: ownBatchId,
                rowNumber: 1,
                sourceKey: 'other-stock',
                targetModelKey: 'med.product',
                productName: 'Synthetic other-business product',
                rawPayload: { QTY: nonbreakingQty },
              },
            });
            return;
          }
          const unfinishedBatchId = `batch-z-${suffix}`;
          await db.pharmacyMigrationBatch.create({
            data: {
              id: unfinishedBatchId,
              organizationId,
              sourceId: ownSourceId,
              label: 'Unfinished',
              status: 'PROFILING',
              profilerVersion: 'test',
            },
          });
          const counts = [preciseQty, '0.000', '-0.00', '-4.00', '  +.00100\t', '1e2', 3, '', null];
          await db.pharmacyMigrationRow.createMany({
            data: [
              ...Array.from({ length: 51 }, (_, i) => ({
                id: `stock-${suffix}-${i + 1}`,
                organizationId,
                batchId: ownBatchId,
                rowNumber: i + 1,
                sourceKey: String(i + 1),
                targetModelKey: 'med.product',
                productName:
                  i === 0 ? 'Synthetic 100% Cotton' : i === 50 ? null : 'Synthetic filler',
                rawPayload: {
                  QTY: counts[i] ?? null,
                  PackQty: ' 0002.00 ',
                  PackUnits: 'n/a',
                  Buyer: 'Synthetic private field',
                },
              })),
              {
                organizationId,
                batchId: ownBatchId,
                rowNumber: 52,
                sourceKey: 'supplier',
                targetModelKey: 'supplier',
                productName: 'Synthetic 100% Cotton',
                rawPayload: { QTY: '9' },
              },
              {
                organizationId,
                batchId: unfinishedBatchId,
                rowNumber: 1,
                sourceKey: 'unfinished',
                targetModelKey: 'med.product',
                productName: 'Synthetic 100% Cotton',
                rawPayload: { QTY: '9' },
              },
            ],
          });
        });
      }
    }, 60_000);

    it('counts only profiled medicine rows and positive decimal strings, and pages in source order', async () => {
      asBusiness(org);
      const first = await readImportedStock({});
      expect(first).toMatchObject({
        importedRows: 51,
        reportedStockRows: 2,
        matchingRows: 51,
        page: 1,
        pages: 2,
        pageSize: 50,
      });
      expect(first?.rows.map((row) => row.rowNumber)).toEqual(
        Array.from({ length: 50 }, (_, i) => i + 1)
      );
      expect(first?.rows.slice(0, 9).map((row) => row.originalQty)).toEqual([
        preciseQty,
        '0.000',
        '-0.00',
        '-4.00',
        '  +.00100\t',
        null,
        null,
        null,
        null,
      ]);
      const last = await readImportedStock({ page: '999999999' });
      expect(last).toMatchObject({ page: 2, pages: 2 });
      expect(last?.rows.map((row) => [row.rowNumber, row.productName])).toEqual([[51, null]]);
    });

    it('matches a literal case-insensitive substring without changing totals or projecting private fields', async () => {
      asBusiness(org);
      const view = await readImportedStock({ q: '  100% coTTon  ' });
      expect(view).toStrictEqual({
        importedRows: 51,
        reportedStockRows: 2,
        matchingRows: 1,
        search: '100% coTTon',
        page: 1,
        pages: 1,
        pageSize: 50,
        rows: [
          {
            id: `stock-${suffix}-1`,
            sourceId,
            batchId,
            rowNumber: 1,
            productName: 'Synthetic 100% Cotton',
            originalQty: preciseQty,
            originalPackQty: ' 0002.00 ',
            originalPackUnits: null,
          },
        ],
      });
    });

    it('keeps another business out of matches and totals', async () => {
      asBusiness(org);
      await expect(readImportedStock({ q: 'other-business', page: '2' })).resolves.toMatchObject({
        importedRows: 51,
        reportedStockRows: 2,
        matchingRows: 0,
        page: 1,
        pages: 1,
        rows: [],
      });
      asBusiness(otherOrg);
      const view = await readImportedStock({ q: 'other-business' });
      expect(view).toMatchObject({ importedRows: 1, matchingRows: 1 });
      expect(view?.rows.map((row) => row.productName)).toEqual([
        'Synthetic other-business product',
      ]);
      expect(view?.rows[0]?.originalQty).toBe(nonbreakingQty);
    });

    it('counts a positive quantity when the same source text is accepted for display', async () => {
      asBusiness(otherOrg);
      const view = await readImportedStock({});
      expect(view?.rows[0]?.originalQty).toBe(nonbreakingQty);
      expect(view?.reportedStockRows).toBe(1);
    });
  }
);
