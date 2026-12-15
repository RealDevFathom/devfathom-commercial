// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { findDuplicateSupplierInvoice } from './supplier-invoice-duplicate';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const describeDb = runtimeUrl ? describe : describe.skip;
let scoped: typeof import('@/lib/tenancy/scoped-db');

describeDb('supplier invoice duplicate lookup in PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
  }, 120_000);

  it('matches exact references, rejects case variants across branches, and isolates suppliers and businesses', async () => {
    const rollback = new Error('rollback synthetic invoice fixtures');
    const suffix = randomUUID();
    await expect(
      scoped.withPlatformDb(async (db) => {
        const makeOrganization = (label: string) =>
          db.organization.create({
            data: {
              slug: `fixture-invoice-${label}-${suffix}`,
              legalName: 'Invoice fixture',
              displayName: 'Invoice fixture',
              vertical: 'PHARMACY',
            },
            select: { id: true },
          });
        const first = await makeOrganization('a');
        const second = await makeOrganization('b');
        const seed = (organizationId: string, local: boolean) =>
          scoped.withOrganizationDefaults(db, organizationId, async (tenant) => {
            const branch = (code: string) =>
              tenant.pharmacyBranch.create({
                data: {
                  organizationId,
                  code,
                  name: code,
                  city: 'Fixture',
                  provinceCode: 'PB',
                  addressLine: 'Test',
                },
              });
            const supplier = (name: string) =>
              tenant.pharmacySupplier.create({ data: { organizationId, name } });
            const [main, annex, vendor, other] = await Promise.all([
              branch('MAIN'),
              branch('ANNEX'),
              supplier('Fixture vendor'),
              supplier('Other fixture vendor'),
            ]);
            const date = new Date('2026-01-01T00:00:00Z');
            const receipt = (
              ref: string,
              supplierId: string,
              branchId: string,
              createdAt: Date,
              key: string
            ) =>
              tenant.pharmacyGoodsReceipt.create({
                data: {
                  id: `${key}-${suffix}`,
                  organizationId,
                  branchId,
                  supplierId,
                  reference: `GR-${key}`,
                  supplierInvoiceRef: ref,
                  supplierInvoiceDate: date,
                  warrantyEvidenceRef: 'Fixture warranty',
                  receivedByUserId: 'fixture-receiver',
                  receivedAt: date,
                  directPurchase: true,
                  bypassReason: 'Fixture receipt',
                  bypassApprovedByUserId: 'fixture-approver',
                  bypassApprovedAt: date,
                  createdAt,
                },
                select: { id: true, reference: true, status: true },
              });
            const expected = await receipt(
              'Inv-42',
              vendor.id,
              annex.id,
              date,
              local ? 'local' : 'foreign'
            );
            if (local) {
              // The normalized invoice index now prevents new case variants. The
              // unit test checks the lookup order for pre-index duplicates.
              await tenant.$executeRawUnsafe('SAVEPOINT case_variant');
              await expect(
                receipt('inv-42', vendor.id, main.id, date, 'duplicate')
              ).rejects.toMatchObject({ code: 'P2002' });
              await tenant.$executeRawUnsafe('ROLLBACK TO SAVEPOINT case_variant');
            }
            return { vendor, other, expected };
          });

        const local = await seed(first.id, true);
        const foreign = await seed(second.id, false);
        await scoped.withOrganizationDefaults(db, first.id, async (tenant) => {
          const find = (
            supplierId: string,
            supplierInvoiceRef: string,
            organizationId = first.id
          ) =>
            findDuplicateSupplierInvoice(tenant, {
              organizationId,
              supplierId,
              supplierInvoiceRef,
            });
          await expect(find(local.vendor.id, ' iNV-42 ')).resolves.toEqual(local.expected);
          await expect(find(local.vendor.id, 'INV-4')).resolves.toBeNull();
          await expect(find(local.other.id, 'INV-42')).resolves.toBeNull();
          await expect(find(foreign.vendor.id, 'INV-42', second.id)).resolves.toBeNull();
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});
