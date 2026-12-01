/**
 * @vitest-environment node
 *
 * P31a: a supplier invoice number is recorded once per supplier, in any letter case and
 * with any surrounding spaces, even when two receipts for the same bill are drafted at the
 * same moment. Runs against a real migrated PostgreSQL as the restricted runtime role (the
 * suite first proves it is neither SUPERUSER nor BYPASSRLS). The fixtures are synthetic and
 * belong to two businesses created for this run only.
 *
 * Requires TEST_DATABASE_URL (scripts/run-pharmacy-db-tests.sh sets it). Without it the
 * suite reports skipped.
 */
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type Shop = {
  organizationId: string;
  branchId: string;
  supplierId: string;
  otherSupplierId: string;
};

let scoped: typeof import('@/lib/tenancy/scoped-db');
let guard: typeof import('./supplier-invoice-duplicate');

const describeDatabase = TEST_DATABASE_URL ? describe : describe.skip;
const run = randomUUID().slice(0, 8);
const RECEIVED = new Date('2026-11-30T09:00:00Z');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  scoped = await import('@/lib/tenancy/scoped-db');
  guard = await import('./supplier-invoice-duplicate');
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  await assertRlsEnforcingRole(scoped.withPlatformDb);
}, 120_000);

async function makeShop(label: string): Promise<Shop> {
  return scoped.withPlatformDb(async (db) => {
    const organization = await db.organization.create({
      data: {
        slug: `fixture-p31a-${label}-${run}`,
        legalName: 'P31a invoice fixture',
        displayName: 'P31a invoice fixture',
        vertical: 'PHARMACY',
      },
      select: { id: true },
    });
    return scoped.withOrganizationDefaults(db, organization.id, async (tenant) => {
      const branch = await tenant.pharmacyBranch.create({
        data: {
          organizationId: organization.id,
          code: 'MAIN',
          name: 'Main',
          city: 'Fixture',
          provinceCode: 'PB',
          addressLine: 'Test',
        },
        select: { id: true },
      });
      const supplier = await tenant.pharmacySupplier.create({
        data: { organizationId: organization.id, name: 'Fixture vendor' },
        select: { id: true },
      });
      const other = await tenant.pharmacySupplier.create({
        data: { organizationId: organization.id, name: 'Other fixture vendor' },
        select: { id: true },
      });
      return {
        organizationId: organization.id,
        branchId: branch.id,
        supplierId: supplier.id,
        otherSupplierId: other.id,
      };
    });
  });
}

function draftReceipt(
  db: ScopedDb,
  shop: Shop,
  reference: string,
  ref: string,
  supplierId = shop.supplierId
) {
  return db.pharmacyGoodsReceipt.create({
    data: {
      organizationId: shop.organizationId,
      branchId: shop.branchId,
      supplierId,
      reference,
      supplierInvoiceRef: ref,
      supplierInvoiceDate: RECEIVED,
      warrantyEvidenceRef: 'Fixture warranty',
      receivedByUserId: 'fixture-receiver',
      receivedAt: RECEIVED,
      directPurchase: true,
      bypassReason: 'Fixture receipt',
      bypassApprovedByUserId: 'fixture-approver',
      bypassApprovedAt: RECEIVED,
    },
    select: { id: true, reference: true },
  });
}

/** Check, then file: the same two steps createGoodsReceipt takes in one transaction. */
function fileReceipt(db: ScopedDb, shop: Shop, reference: string, ref: string) {
  return guard
    .assertSupplierInvoiceUnfiled(db, {
      organizationId: shop.organizationId,
      supplierId: shop.supplierId,
      supplierInvoiceRef: ref,
    })
    .then(() => draftReceipt(db, shop, reference, ref));
}

/** Resolves once `pending` has settled or another session is waiting for a lock. */
async function settledOrWaitingForLock(pending: Promise<unknown>): Promise<void> {
  let settled = false;
  void pending.then(
    () => (settled = true),
    () => (settled = true)
  );
  const deadline = Date.now() + 10_000;
  while (!settled && Date.now() < deadline) {
    const [{ waiting }] = await scoped.withPlatformDb(
      (db) =>
        db.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND locktype = 'advisory'`
    );
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describeDatabase('a supplier invoice number is recorded once (P31a)', () => {
  it('refuses the second of two concurrent receipts for the same bill and names the first', async () => {
    const shop = await makeShop('race');
    let firstFiled!: () => void;
    const filed = new Promise<void>((resolve) => (firstFiled = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));

    const first = scoped.withTenantDb(
      shop.organizationId,
      async (db) => {
        const receipt = await fileReceipt(db, shop, `GR-A-${run}`, 'INV-77');
        firstFiled();
        await released;
        return receipt;
      },
      { timeout: 30_000 }
    );
    await filed;
    // The second clerk types the same bill while the first transaction is still open.
    const second = scoped.withTenantDb(
      shop.organizationId,
      (db) => fileReceipt(db, shop, `GR-B-${run}`, ' inv-77 '),
      { timeout: 30_000 }
    );
    second.catch(() => undefined);
    await settledOrWaitingForLock(second);
    release();

    await expect(first).resolves.toMatchObject({ reference: `GR-A-${run}` });
    const refusal = await second.then(
      () => null,
      (error: unknown) => error
    );
    expect(refusal).toBeInstanceOf(guard.DuplicateSupplierInvoiceError);
    expect((refusal as Error).message).toBe(
      `Supplier invoice inv-77 is already filed as receipt GR-A-${run}. A bill is received once.`
    );
    const filedRefs = await scoped.withTenantDb(shop.organizationId, (db) =>
      db.pharmacyGoodsReceipt.findMany({
        where: { organizationId: shop.organizationId },
        select: { reference: true },
      })
    );
    expect(filedRefs).toEqual([{ reference: `GR-A-${run}` }]);
  }, 60_000);

  it('makes the database refuse a case or spacing variant written past the application check', async () => {
    const shop = await makeShop('index');
    await scoped.withTenantDb(shop.organizationId, (db) =>
      draftReceipt(db, shop, `GR-C-${run}`, 'INV-88')
    );
    for (const [reference, variant] of [
      [`GR-D-${run}`, 'inv-88'],
      [`GR-E-${run}`, '  Inv-88  '],
    ] as const) {
      const refusal = await scoped
        .withTenantDb(shop.organizationId, (db) => draftReceipt(db, shop, reference, variant))
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(refusal).toMatchObject({ code: 'P2002' });
      expect(guard.isSupplierInvoiceUniqueViolation(refusal)).toBe(true);
    }
  }, 60_000);

  it('still accepts the same number from another supplier or another business', async () => {
    const shop = await makeShop('scope');
    const elsewhere = await makeShop('scope-other');
    await scoped.withTenantDb(shop.organizationId, (db) =>
      fileReceipt(db, shop, `GR-F-${run}`, 'INV-99')
    );
    await expect(
      scoped.withTenantDb(shop.organizationId, (db) =>
        draftReceipt(db, shop, `GR-G-${run}`, 'inv-99', shop.otherSupplierId)
      )
    ).resolves.toMatchObject({ reference: `GR-G-${run}` });
    await expect(
      scoped.withTenantDb(elsewhere.organizationId, (db) =>
        fileReceipt(db, elsewhere, `GR-H-${run}`, 'inv-99')
      )
    ).resolves.toMatchObject({ reference: `GR-H-${run}` });
  }, 60_000);
});
