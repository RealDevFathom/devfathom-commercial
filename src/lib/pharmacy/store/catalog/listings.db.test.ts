// @vitest-environment node
/** #2429. Run on migrated, disposable PostgreSQL as the restricted runtime role. */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) process.env.DATABASE_URL = testUrl;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let receiveLot: typeof import('../../stock-ledger').receiveLot;
let listShopPacks: typeof import('./listings').listShopPacks;

const org = 'shop_' + randomUUID();
const rival = 'other_' + randomUUID();
const past = new Date('2020-01-01');
const future = new Date('2099-01-01');

async function branch(organizationId = org) {
  return withTenantDb(organizationId, async (db) => {
    const { id: branchId } = await db.pharmacyBranch.create({
      data: {
        organizationId,
        code: randomUUID(),
        name: 'Test',
        addressLine: 'Test',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    const { id: stockLocationId } = await db.pharmacyStockLocation.create({
      data: { organizationId, branchId, code: randomUUID(), name: 'Stock', kind: 'STORE' },
    });
    return { organizationId, branchId, stockLocationId, actorId: 'shop-test' };
  });
}
type Branch = Awaited<ReturnType<typeof branch>>;

function browse(
  { organizationId, branchId }: Branch,
  filters: Partial<Parameters<typeof listShopPacks>[2]> = {}
) {
  return withTenantDb(organizationId, async (db) => {
    // Every path, including a direct link, must work without taking stock locks or writing holds.
    await db.$executeRaw`SET TRANSACTION READ ONLY`;
    return listShopPacks(
      db,
      { organizationId, branchId },
      {
        page: 1,
        hiddenMedicineIds: [],
        hiddenFamilies: [],
        ...filters,
      }
    );
  });
}

async function pack(
  db: ScopedDb,
  organizationId: string,
  productName: string,
  options: {
    rx?: boolean;
    controlled?: boolean;
    restricted?: boolean;
    saleable?: boolean;
    productFamily?: 'DEVICE' | 'PHARMACEUTICAL';
    brandName?: string;
    presentation?: string;
    effectiveTo?: Date;
  } = {}
) {
  const { presentation = 'Tablet', effectiveTo, ...flags } = options;
  const medicine = await db.medicine.create({
    data: {
      organizationId,
      productName,
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      otc: !flags.rx && !flags.controlled && !flags.restricted,
      ...flags,
      presentations: { create: { organizationId, presentation } },
    },
    include: { presentations: true },
  });
  const presentationId = medicine.presentations[0]!.id;
  const level = { organizationId, presentationId, version: 1, effectiveFrom: past, effectiveTo };
  const strip = await db.packLevel.create({
    data: { ...level, versionGroupId: randomUUID(), level: 'STRIP', unitsPerParent: 1 },
  });
  await db.packLevel.create({
    data: {
      ...level,
      versionGroupId: randomUUID(),
      level: 'UNIT',
      unitsPerParent: 10,
      parentPackLevelId: strip.id,
    },
  });
  return { medicineId: medicine.id, presentationId, packLevelId: strip.id };
}

async function stock(
  db: ScopedDb,
  scope: Branch,
  { medicineId, packLevelId }: Awaited<ReturnType<typeof pack>>,
  {
    quantityUnits = 10,
    printedMrpMinor = 500,
    expiresAt = future,
    claimed = 0,
    quarantine = false,
  } = {}
) {
  const { organizationId, branchId, stockLocationId } = scope;
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;
  const batch = await db.pharmacyManufacturingBatch.create({
    data: {
      organizationId,
      medicineId,
      batchNumber: randomUUID(),
      expiresAt,
      expiryPrecision: 'DAY',
    },
  });
  const { lot } = await receiveLot(db, scope, {
    manufacturingBatchId: batch.id,
    packLevelId,
    stockLocationId,
    quantityUnits: quarantine ? 0 : quantityUnits,
    unitsPerPack: 10,
    printedMrpMinor,
    supplierName: 'Private supplier',
    supplierInvoiceRef: randomUUID(),
    unitCostMinor: 1,
    receivedExpiresAt: expiresAt,
    receivedExpiryPrecision: 'DAY',
    receivedAt: past,
    idempotencyKey: randomUUID(),
    quarantine: quarantine
      ? {
          units: quantityUnits,
          stockLocationId,
          idempotencyKey: randomUUID(),
          reason: 'Held at receiving',
        }
      : undefined,
  });
  if (claimed) {
    await db.pharmacySupplierClaim.create({
      data: {
        organizationId,
        branchId,
        inventoryLotId: lot.id,
        reservedUnits: claimed,
        returnBy: future,
        createdById: scope.actorId,
      },
    });
  }
  return lot.id;
}

describe.skipIf(!testUrl)('#2429 shop catalogue and checkout', () => {
  beforeAll(async () => {
    const tenancy = await import('@/lib/tenancy/scoped-db');
    withTenantDb = tenancy.withTenantDb;
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    ({ receiveLot } = await import('../../stock-ledger'));
    ({ listShopPacks } = await import('./listings'));
    await tenancy.withPlatformDb((db) =>
      db.organization.createMany({
        data: [org, rival].map((id) => ({
          id,
          slug: id,
          legalName: id,
          displayName: id,
          vertical: 'PHARMACY' as const,
          status: 'ACTIVE' as const,
        })),
      })
    );
  }, 60_000);

  it('includes Rx, controlled and restricted packs, and honors visibility on every lookup', async () => {
    const scope = await branch();
    const { rx, device } = await withTenantDb(org, async (db) => {
      const rx = await pack(db, org, 'Alpha', {
        rx: true,
        brandName: 'Rose',
        presentation: '5%_gel',
      });
      const controlled = await pack(db, org, 'Bravo', { controlled: true });
      const restricted = await pack(db, org, 'Charlie', { restricted: true });
      const device = await pack(db, org, 'Delta', { productFamily: 'DEVICE' });
      for (const item of [rx, controlled, restricted, device]) await stock(db, scope, item);
      return { rx, device };
    });
    const result = await browse(scope, { search: '', family: '' });
    expect(result.items.map((item) => [item.productName, item.prescriptionNeeded])).toEqual([
      ['Alpha', true],
      ['Bravo', true],
      ['Charlie', true],
      ['Delta', false],
    ]);
    for (const search of ['aLpH', 'ROSE', '%', '_']) {
      expect((await browse(scope, { search })).items).toEqual([result.items[0]]);
    }
    expect((await browse(scope, { family: 'DEVICE' })).items).toEqual([result.items[3]]);
    const hidden = { hiddenMedicineIds: [rx.medicineId], hiddenFamilies: ['DEVICE'] };
    expect((await browse(scope, hidden)).items).toEqual(result.items.slice(1, 3));
    for (const filter of [
      { pack: rx.packLevelId },
      { pack: device.packLevelId },
      { search: 'Rose' },
      { search: 'Delta' },
      { family: 'DEVICE' },
    ]) {
      expect(await browse(scope, { ...hidden, ...filter })).toEqual({ items: [], hasMore: false });
    }
  });

  it('quotes only available whole packs at the first eligible lot price and hides invalid packs', async () => {
    const scope = await branch();
    const visible = await withTenantDb(org, async (db) => {
      const item = await pack(db, org, 'Visible', { brandName: 'Acme' });
      await stock(db, scope, item, { printedMrpMinor: 600 });
      await stock(db, scope, item, {
        expiresAt: new Date('2090-01-01'),
        printedMrpMinor: 450,
        quantityUnits: 19,
        claimed: 9,
      });
      await stock(db, scope, item, { printedMrpMinor: 100, expiresAt: new Date('2021-01-01') });
      await stock(db, scope, item, {
        printedMrpMinor: 150,
        expiresAt: new Date('2080-01-01'),
        quarantine: true,
      });
      await stock(db, scope, await pack(db, org, 'Held'), { claimed: 10 });
      await stock(db, scope, await pack(db, org, 'Loose'), { quantityUnits: 9 });
      await stock(db, scope, await pack(db, org, 'Unpriced'), { printedMrpMinor: 0 });
      await stock(db, scope, await pack(db, org, 'Disabled', { saleable: false }));
      await stock(db, scope, await pack(db, org, 'Old', { effectiveTo: new Date('2021-01-01') }));
      await pack(db, org, 'Imported without stock');
      return item;
    });
    expect(await browse(scope)).toEqual({
      items: [
        {
          medicineId: visible.medicineId,
          presentationId: visible.presentationId,
          packLevelId: visible.packLevelId,
          productName: 'Visible',
          brandName: 'Acme',
          presentation: 'Tablet',
          packLabel: 'STRIP',
          unitsPerPack: 10,
          unitPriceMinor: 450,
          availablePacks: 2,
          family: 'PHARMACEUTICAL',
          prescriptionNeeded: false,
        },
      ],
      hasMore: false,
    });
  });

  it('drops a last pack from its direct link as soon as another claim holds it', async () => {
    const scope = await branch();
    const { inventoryLotId, direct } = await withTenantDb(org, async (db) => {
      const item = await pack(db, org, 'Last pack');
      const inventoryLotId = await stock(db, scope, item);
      return { inventoryLotId, direct: { pack: item.packLevelId } };
    });
    expect((await browse(scope, direct)).items).toMatchObject([{ availablePacks: 1 }]);
    await withTenantDb(org, (db) =>
      db.pharmacySupplierClaim.create({
        data: {
          organizationId: org,
          branchId: scope.branchId,
          inventoryLotId,
          reservedUnits: 1,
          returnBy: future,
          createdById: scope.actorId,
        },
      })
    );
    expect(await browse(scope, direct)).toEqual({ items: [], hasMore: false });
    expect(await browse(scope)).toEqual({ items: [], hasMore: false });
  });

  it('uses the current branch price, then the pharmacy price, capped at the lot MRP', async () => {
    const main = await branch();
    const other = await branch();
    const item = await withTenantDb(org, async (db) => {
      const item = await pack(db, org, 'Shared');
      const { presentationId, packLevelId } = item;
      const price = {
        organizationId: org,
        presentationId,
        packLevelId,
        source: 'manual',
        createdById: main.actorId,
        mrpMinor: 500,
        effectiveFrom: past,
      };
      const override = { ...price, branchId: main.branchId, isOverride: true };
      await db.pharmacyPackPrice.createMany({
        data: [
          { ...price, sellingPriceMinor: 400 },
          { ...override, sellingPriceMinor: 350 },
          { ...override, sellingPriceMinor: 200, effectiveFrom: future },
        ],
      });
      await stock(db, main, item);
      await stock(db, other, item, { quantityUnits: 30 });
      return item;
    });
    const direct = { pack: item.packLevelId };
    expect((await browse(main, direct)).items).toMatchObject([
      { unitPriceMinor: 350, availablePacks: 1 },
    ]);
    expect((await browse(other, direct)).items).toMatchObject([
      { unitPriceMinor: 400, availablePacks: 3 },
    ]);
    await withTenantDb(org, (db) =>
      stock(db, main, item, { printedMrpMinor: 300, expiresAt: new Date('2090-01-01') })
    );
    expect((await browse(main, direct)).items).toMatchObject([
      { unitPriceMinor: 300, availablePacks: 2 },
    ]);
  });

  it('isolates a rival pharmacy and an empty branch even for a known pack link', async () => {
    const main = await branch();
    const empty = await branch();
    const foreign = await branch(rival);
    for (const scope of [main, foreign]) {
      await withTenantDb(scope.organizationId, async (db) => {
        const item = await pack(db, scope.organizationId, 'Same name');
        await stock(db, scope, item, { printedMrpMinor: scope === main ? 500 : 700 });
      });
    }
    const local = await browse(main);
    const remote = await browse(foreign);
    expect(local.items).toMatchObject([{ unitPriceMinor: 500 }]);
    expect(remote.items).toMatchObject([{ unitPriceMinor: 700 }]);
    expect((await browse(main, { pack: remote.items[0]!.packLevelId })).items).toEqual([]);
    expect((await browse(empty, { pack: local.items[0]!.packLevelId })).items).toEqual([]);
    expect(await browse(empty)).toEqual({ items: [], hasMore: false });
    await withTenantDb(org, (db) =>
      db.pharmacyBranch.update({ where: { id: main.branchId }, data: { active: false } })
    );
    expect((await browse(main, { pack: local.items[0]!.packLevelId })).items).toEqual([]);
    expect(await browse(main)).toEqual({ items: [], hasMore: false });
  });

  it('pages after visibility and whole-pack checks with a stable order for tied names', async () => {
    const scope = await branch();
    const ids = await withTenantDb(org, async (db) => {
      await stock(db, scope, await pack(db, org, 'A partial pack'), { quantityUnits: 9 });
      const ids: string[] = [];
      for (let i = 0; i < 25; i++) {
        const item = await pack(db, org, 'Tie');
        await stock(db, scope, item);
        ids.push(item.packLevelId);
      }
      return ids;
    });
    const first = await browse(scope);
    const second = await browse(scope, { page: 2 });
    expect(first.items).toHaveLength(24);
    expect(first.hasMore).toBe(true);
    expect(second.items).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect([...first.items, ...second.items].map((item) => item.packLevelId).sort()).toEqual(
      ids.sort()
    );
    expect(await browse(scope)).toEqual(first);
    const filtered = await browse(scope, { hiddenMedicineIds: [first.items[0]!.medicineId] });
    expect(filtered.items).toHaveLength(24);
    expect(filtered.hasMore).toBe(false);
  }, 60_000);
  it('rechecks quotes and files, serializes checkout retries and leaves all stock free for review', async () => {
    const { submitOrder, recentOrders } = await import('../checkout/orders');
    const identity = await import('../identity');
    const scope = await branch();
    const { shopKey, revision, customerId, otc, regulated } = await withTenantDb(
      org,
      async (db) => {
        const shop = await db.pharmacyShop.upsert({
          where: { organizationId: org },
          create: { organizationId: org, enabled: true, branchIds: [scope.branchId], revision: 1 },
          update: { enabled: true, branchIds: [scope.branchId], revision: 1 },
        });
        const patient = await db.pharmacyPatient.create({
          data: { organizationId: org, displayName: 'Shop buyer' },
        });
        const customer = await db.pharmacyCustomer.create({
          data: { organizationId: org, patientId: patient.id, displayName: 'Shop buyer' },
        });
        const otc = await pack(db, org, 'Shop stock');
        const regulated = await pack(db, org, 'Requires review', { controlled: true });
        await stock(db, scope, otc, { quantityUnits: 20 });
        await stock(db, scope, regulated);
        return { ...shop, customerId: customer.id, otc, regulated };
      }
    );
    const line = {
      packLevelId: otc.packLevelId,
      quantity: 1,
      unitPriceMinor: 500,
      unitsPerPack: 10,
    };
    const input = {
      shopKey,
      revision,
      branchId: scope.branchId,
      clientRequestKey: randomUUID(),
      fulfillment: 'COLLECT' as const,
      lines: [line],
    };
    const call = { organizationId: org, ip: '192.0.2.2', customerId, token: 'session', input };
    // Identity itself is covered by the separate phone and branch isolation suite.
    const authenticated = vi.spyOn(identity, 'readStoreSession').mockResolvedValue({ customerId });
    try {
      for (const bad of [
        { unitPriceMinor: 1 },
        { unitsPerPack: 1 },
        { quantity: 3 },
        { packLevelId: 'foreign' },
      ]) {
        await expect(
          submitOrder({ ...call, input: { ...input, lines: [{ ...line, ...bad }] } })
        ).rejects.toThrow(/QUOTE|ORDERABLE/);
      }
      const rx = { ...input, lines: [line, { ...line, packLevelId: regulated.packLevelId }] };
      await expect(submitOrder({ ...call, input: rx })).rejects.toThrow(/prescription/);
      await expect(
        submitOrder({
          ...call,
          input: rx,
          photo: { contentType: 'image/png', bytes: Buffer.from('fake') },
        })
      ).rejects.toThrow(/valid/);
      authenticated.mockResolvedValueOnce(null);
      expect(await submitOrder(call)).toBeNull();
      const [a, b] = await Promise.all([submitOrder(call), submitOrder(call)]);
      expect(a).toEqual(b);
      expect(a).toMatchObject({ status: 'PENDING', totalMinor: 500, fulfillment: 'COLLECT' });
      await expect(
        submitOrder({ ...call, input: { ...input, lines: [{ ...line, quantity: 2 }] } })
      ).rejects.toThrow('REQUEST_KEY_CONFLICT');
      await withTenantDb(org, async (db) => {
        expect(await db.pharmacyShopOrder.count({ where: { customerId } })).toBe(1);
        expect(await db.pharmacyCustomerOrder.count({ where: { customerId } })).toBe(0);
        expect(
          await db.pharmacyRestockReservation.count({ where: { branchId: scope.branchId } })
        ).toBe(0);
        expect(
          await db.auditLog.count({
            where: { targetId: a!.id, action: 'pharmacyShop.submitOrder' },
          })
        ).toBe(1);
        expect(await recentOrders(db, scope, customerId)).toEqual([a]);
        expect(await recentOrders(db, scope, 'unrelated')).toEqual([]);
        await db.pharmacyShop.update({
          where: { organizationId: org },
          data: { hiddenMedicineIds: [otc.medicineId], revision: { increment: 1 } },
        });
      });
      expect(
        await withTenantDb(rival, (db) => db.pharmacyShopOrder.count({ where: { id: a!.id } }))
      ).toBe(0);
      expect(await submitOrder(call)).toEqual(a);
      await expect(
        submitOrder({ ...call, input: { ...input, clientRequestKey: randomUUID() } })
      ).rejects.toThrow('QUOTE_CHANGED');
      await expect(
        submitOrder({
          ...call,
          input: { ...input, revision: revision + 1, clientRequestKey: randomUUID() },
        })
      ).rejects.toThrow('ITEM_NOT_ORDERABLE');
    } finally {
      authenticated.mockRestore();
    }
  }, 60000);
});
