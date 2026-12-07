/**
 * UR1 against migrated PostgreSQL with FORCED row level security: stock bought below box level
 * may be received with no batch and no expiry. Skipped (never silently passed) when the
 * database URL is absent.
 */
import { randomBytes } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG_A = `org_ur1_a_${suffix}`;
const ORG_B = `org_ur1_b_${suffix}`;
const BRANCH_A1 = `branch_ur1_a1_${suffix}`;
const BRANCH_A2 = `branch_ur1_a2_${suffix}`;
const RECEIVER = 'user_ur1_receiver';
const APPROVER = 'user_ur1_manager';
const RECEIVED_AT = new Date('2026-09-02T09:00:00.000Z');
const EXPIRY = new Date('2027-06-01T00:00:00.000Z');

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  receipts: typeof import('./goods-receipt');
  ledger: typeof import('./stock-ledger');
  inventory: typeof import('./inventory');
  record: typeof import('./record-unrecorded-batch');
  untracked: typeof import('./untracked-receipt');
  stock: typeof import('./untracked-stock');
  drap: typeof import('./drap-monitoring');
  receiving: typeof import('./receiving');
};
let deps: Deps;

const inOrg = <T>(organizationId: string, work: (db: ScopedDb) => Promise<T>) =>
  deps.withTenantDb(organizationId, work);

let unique = 0;
const tag = (label: string) => `${suffix}-${label}-${(unique += 1)}`;

async function reason(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error
      ? `${(error as { reason?: string }).reason ?? ''} ${error.message}`
      : String(error);
  }
  return 'ACCEPTED';
}

type Fixture = {
  organizationId: string;
  branchId: string;
  supplierId: string;
  storeId: string;
  medicineId: string;
  boxId: string;
  stripId: string;
  unitId: string;
  registration: string;
};

async function branch(db: ScopedDb, organizationId: string, branchId: string) {
  await db.pharmacyBranch.createMany({
    data: [
      {
        id: branchId,
        organizationId,
        code: branchId,
        name: `Branch ${branchId}`,
        addressLine: '1 Test Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    ],
    skipDuplicates: true,
  });
}

/** A medicine with BOX(1) > STRIP(10) > UNIT(10) levels, a licensed supplier and a shelf. */
async function fixture(
  organizationId: string,
  branchId: string,
  label: string,
  options: { controlled?: boolean; topLevelOnly?: boolean } = {}
): Promise<Fixture> {
  return inOrg(organizationId, async (db) => {
    await branch(db, organizationId, branchId);
    const registration = `DRAP-${tag(label)}`;
    const medicine = await db.medicine.create({
      data: {
        organizationId,
        productName: `Loose strip ${tag(label)}`,
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        controlled: options.controlled ?? false,
        drapRegistrationNumber: registration,
        presentations: { create: { organizationId, presentation: 'Tablet, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const presentationId = medicine.presentations[0]!.id;
    const level = (name: string, parent: string | null, per: number) =>
      db.packLevel.create({
        data: {
          organizationId,
          presentationId,
          parentPackLevelId: parent,
          versionGroupId: `${name}-${tag(label)}`,
          version: 1,
          level: name,
          unitsPerParent: per,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
    const box = await level(options.topLevelOnly ? 'STRIP' : 'BOX', null, 1);
    const strip = options.topLevelOnly ? box : await level('STRIP', box.id, 10);
    const unit = options.topLevelOnly ? box : await level('UNIT', strip.id, 10);
    const store = await db.pharmacyStockLocation.create({
      data: {
        organizationId,
        branchId,
        code: `MAIN-${tag(label)}`,
        name: 'Main shelf',
        kind: 'STORE',
      },
    });
    const supplier = await db.pharmacySupplier.create({
      data: {
        organizationId,
        name: `Distributor ${tag(label)}`,
        authorized: true,
        licences: {
          create: {
            licenceType: 'DRUG_SALE',
            licenceNumber: `DSL-${tag(label)}`,
            issuingAuthority: 'DRAP',
            issuedAt: new Date('2025-01-01T00:00:00.000Z'),
            expiresAt: new Date('2028-01-01T00:00:00.000Z'),
            verifiedAt: new Date('2025-01-02T00:00:00.000Z'),
          },
        },
      },
    });
    return {
      organizationId,
      branchId,
      supplierId: supplier.id,
      storeId: store.id,
      medicineId: medicine.id,
      boxId: box.id,
      stripId: strip.id,
      unitId: unit.id,
      registration,
    };
  });
}

const scopeOf = (f: Fixture) => ({
  organizationId: f.organizationId,
  branchId: f.branchId,
  actorId: RECEIVER,
});

type Line = {
  packLevelId: string;
  unitsPerPack: number;
  untracked: boolean;
  batchNumber?: string | null;
  packs?: number;
  acknowledged?: boolean;
};

/** A DRAFT direct-purchase receipt carrying the given lines. */
async function draft(db: ScopedDb, f: Fixture, label: string, lines: Line[]) {
  return db.pharmacyGoodsReceipt.create({
    data: {
      organizationId: f.organizationId,
      branchId: f.branchId,
      reference: `GRN-${tag(label)}`,
      supplierId: f.supplierId,
      supplierInvoiceRef: `INV-${tag(label)}`,
      supplierInvoiceDate: RECEIVED_AT,
      warrantyEvidenceRef: `WARRANTY-${tag(label)}`,
      receivedByUserId: RECEIVER,
      receivedAt: RECEIVED_AT,
      directPurchase: true,
      bypassReason: 'Emergency cash-and-carry purchase.',
      bypassApprovedByUserId: APPROVER,
      bypassApprovedAt: RECEIVED_AT,
      lines: {
        create: lines.map((line, index) => {
          const packs = line.packs ?? 3;
          const units = packs * line.unitsPerPack;
          const batchNumber =
            line.batchNumber === undefined
              ? line.untracked
                ? null
                : `B-${tag(label)}`
              : line.batchNumber;
          return {
            lineNumber: index + 1,
            medicineId: f.medicineId,
            packLevelId: line.packLevelId,
            batchNumber,
            printedExpiry: line.untracked ? null : EXPIRY,
            expiryPrecision: line.untracked ? null : ('DAY' as const),
            untracked: line.untracked,
            untrackedAcknowledgedById:
              line.untracked && line.acknowledged !== false ? RECEIVER : null,
            untrackedAcknowledgedAt:
              line.untracked && line.acknowledged !== false ? RECEIVED_AT : null,
            printedMrpMinor: 2_500,
            canonicalUnitsPerPack: line.unitsPerPack,
            receivedPacks: packs,
            receivedCanonicalUnits: units,
            acceptedCanonicalUnits: units,
            invoicedPricePerPackMinor: 1_000,
            unitCostMinor: 100,
            stockLocationId: f.storeId,
          };
        }),
      },
    },
    include: { lines: true },
  });
}

const post = (db: ScopedDb, f: Fixture, goodsReceiptId: string) =>
  deps.receipts.postGoodsReceipt(db, scopeOf(f), { goodsReceiptId, at: RECEIVED_AT });

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scopedDb, receipts, ledger, inventory, record, untracked, stock, drap, receiving, guard] =
    await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('./goods-receipt'),
      import('./stock-ledger'),
      import('./inventory'),
      import('./record-unrecorded-batch'),
      import('./untracked-receipt'),
      import('./untracked-stock'),
      import('./drap-monitoring'),
      import('./receiving'),
      import('@/lib/testing/rls-role-guard'),
    ]);
  deps = {
    withTenantDb: scopedDb.withTenantDb,
    receipts,
    ledger,
    inventory,
    record,
    untracked,
    stock,
    drap,
    receiving,
  };
  await guard.assertRlsEnforcingRole(scopedDb.withPlatformDb);
  await scopedDb.withPlatformDb((db) =>
    db.organization.createMany({
      data: [ORG_A, ORG_B].map((id) => ({
        id,
        slug: id,
        legalName: `UR1 ${id}`,
        displayName: `UR1 ${id}`,
        status: 'ACTIVE' as const,
        requireApprovalAuthenticator: false,
      })),
      skipDuplicates: true,
    })
  );
}, 120_000);

describeIfDatabase('UR1 receipt line CHECK constraints', () => {
  it('admits exactly the two legal shapes', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'check');
    // tracked and untracked, both well formed
    await inOrg(ORG_A, async (db) => {
      await draft(db, f, 'ok', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false },
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true },
      ]);
    });
    const attempts: Array<[string, Line]> = [
      [
        'untracked with a batch',
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, batchNumber: 'B-1' },
      ],
      [
        'tracked with no batch',
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false, batchNumber: null },
      ],
      [
        'tracked with a blank batch',
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false, batchNumber: '   ' },
      ],
      [
        'untracked without acknowledgement',
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, acknowledged: false },
      ],
    ];
    for (const [name, line] of attempts) {
      const outcome = await reason(() => inOrg(ORG_A, (db) => draft(db, f, 'bad', [line])));
      expect(outcome, name).toMatch(/pharmacy_grl_(batch|untracked_ack)_check/);
    }
  });

  it('refuses an untracked lot that carries a received expiry', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'lotcheck');
    const outcome = await reason(() =>
      inOrg(ORG_A, async (db) => {
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: ORG_A,
            medicineId: f.medicineId,
            batchNumber: null,
            expiresAt: null,
          },
        });
        await db.pharmacyInventoryLot.create({
          data: {
            organizationId: ORG_A,
            branchId: f.branchId,
            manufacturingBatchId: batch.id,
            packLevelId: f.stripId,
            unitsPerPack: 10,
            supplierName: 'S',
            supplierInvoiceRef: tag('inv'),
            unitCostMinor: 1,
            printedMrpMinor: 1,
            untracked: true,
            receivedExpiresAt: EXPIRY,
            receivedExpiryPrecision: 'DAY',
          },
        });
      })
    );
    expect(outcome).toContain('pharmacy_inventory_lots_untracked_undated_check');
  });
});

describeIfDatabase('UR1 eligibility on every hierarchy shape', () => {
  it('allows strip and unit under a box, refuses the box and a top-level strip', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'shapes');
    const top = await fixture(ORG_A, BRANCH_A1, 'top', { topLevelOnly: true });
    const allowed = (fx: Fixture, packLevelId: string, extra: object = {}) =>
      inOrg(ORG_A, (db) =>
        deps.untracked.assertUntrackedLineAllowed(
          db,
          ORG_A,
          {
            medicineId: fx.medicineId,
            packLevelId,
            acknowledgedById: RECEIVER,
            acknowledgedAt: RECEIVED_AT,
            ...extra,
          },
          RECEIVED_AT
        )
      );
    await expect(allowed(f, f.stripId)).resolves.toBeUndefined();
    await expect(allowed(f, f.unitId)).resolves.toBeUndefined();
    expect(await reason(() => allowed(f, f.boxId))).toContain('UNTRACKED_NOT_ELIGIBLE');
    expect(await reason(() => allowed(top, top.stripId))).toContain('UNTRACKED_NOT_ELIGIBLE');
    // another medicine's pack level is not this medicine's
    expect(await reason(() => allowed(f, top.stripId))).toContain('MISSING_PACK_CONVERSION');
  });

  it('refuses a missing acknowledgement, a batch, an expiry and a serialized pack', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'refusals');
    const run = (extra: object) =>
      inOrg(ORG_A, (db) =>
        deps.untracked.assertUntrackedLineAllowed(
          db,
          ORG_A,
          {
            medicineId: f.medicineId,
            packLevelId: f.stripId,
            acknowledgedById: RECEIVER,
            acknowledgedAt: RECEIVED_AT,
            ...extra,
          },
          RECEIVED_AT
        )
      );
    expect(await reason(() => run({ acknowledgedById: null }))).toContain(
      'UNTRACKED_ACKNOWLEDGEMENT_REQUIRED'
    );
    expect(await reason(() => run({ batchNumber: 'B-9' }))).toContain('UNTRACKED_WITH_BATCH');
    expect(await reason(() => run({ printedExpiry: EXPIRY }))).toContain('UNTRACKED_WITH_BATCH');
    expect(await reason(() => run({ serialNumber: 'SER1' }))).toContain('UNTRACKED_SERIALIZED');
    expect(await reason(() => run({ gs1Payload: '010123' }))).toContain('UNTRACKED_SERIALIZED');
  });

  it('refuses at posting a line that is not eligible even if drafted that way', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'postrefuse');
    const receipt = await inOrg(ORG_A, (db) =>
      draft(db, f, 'box', [{ packLevelId: f.boxId, unitsPerPack: 100, untracked: true }])
    );
    const outcome = await reason(() => inOrg(ORG_A, (db) => post(db, f, receipt.id)));
    expect(outcome).toContain('UNTRACKED_NOT_ELIGIBLE');
    await inOrg(ORG_A, async (db) => {
      expect(
        await db.pharmacyInventoryLot.count({
          where: { organizationId: ORG_A, branchId: f.branchId, untracked: true },
        })
      ).toBe(0);
    });
  });
});

describeIfDatabase('UR1 posting and stock', () => {
  it('posts an untracked strip onto its own undated batch with the balance on the shelf', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'post');
    const result = await inOrg(ORG_A, async (db) => {
      const receipt = await draft(db, f, 'post', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs: 3 },
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs: 2 },
      ]);
      const posted = await post(db, f, receipt.id);
      const lots = await db.pharmacyInventoryLot.findMany({
        where: { organizationId: ORG_A, id: { in: posted.lines.map((l) => l.inventoryLotId) } },
        include: { batch: true },
        orderBy: { createdAt: 'asc' },
      });
      const balances = await db.pharmacyStockBalance.findMany({
        where: { organizationId: ORG_A, inventoryLotId: { in: lots.map((l) => l.id) } },
      });
      const lines = await db.pharmacyGoodsReceiptLine.findMany({
        where: { organizationId: ORG_A, goodsReceiptId: receipt.id },
        orderBy: { lineNumber: 'asc' },
      });
      return { posted, lots, balances, lines };
    });
    expect(result.posted.lines.map((l) => l.batchExpiryComparison)).toEqual([
      'SKIPPED_UNTRACKED',
      'SKIPPED_UNTRACKED',
    ]);
    expect(result.lots).toHaveLength(2);
    for (const lot of result.lots) {
      expect(lot).toMatchObject({
        untracked: true,
        receivedExpiresAt: null,
        receivedExpiryPrecision: null,
      });
      expect(lot.batch).toMatchObject({ batchNumber: null, expiresAt: null, state: 'ACTIVE' });
    }
    // every untracked lot has its own batch row
    expect(new Set(result.lots.map((lot) => lot.manufacturingBatchId)).size).toBe(2);
    expect(
      result.balances
        .map((b) => [b.stockLocationId, b.disposition, b.onHandUnits])
        .sort((a, b) => Number(a[2]) - Number(b[2]))
    ).toEqual([
      [f.storeId, 'AVAILABLE', 20],
      [f.storeId, 'AVAILABLE', 30],
    ]);
    for (const line of result.lines) {
      expect(line).toMatchObject({
        untracked: true,
        batchNumber: null,
        printedExpiry: null,
        untrackedAcknowledgedById: RECEIVER,
      });
      expect(line.inventoryLotId).not.toBeNull();
    }
  });

  it('keeps tracked lines exactly as before and says the comparison was made', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'tracked');
    await inOrg(ORG_A, async (db) => {
      const receipt = await draft(db, f, 'tracked', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false },
      ]);
      const posted = await post(db, f, receipt.id);
      expect(posted.lines[0]!.batchExpiryComparison).toBe('COMPARED');
      const lot = await db.pharmacyInventoryLot.findFirstOrThrow({
        where: { organizationId: ORG_A, id: posted.lines[0]!.inventoryLotId },
        include: { batch: true },
      });
      expect(lot.untracked).toBe(false);
      expect(lot.batch.batchNumber).not.toBeNull();
      expect(lot.batch.expiresAt).not.toBeNull();
    });
  });

  it('sells dated stock first and the untracked lot last', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'fefo');
    await inOrg(ORG_A, async (db) => {
      const dated = await draft(db, f, 'dated', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false, packs: 1 },
      ]);
      await post(db, f, dated.id);
      const loose = await draft(db, f, 'loose', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs: 1 },
      ]);
      await post(db, f, loose.id);
      const candidates = await deps.ledger.loadStockCandidatesForRead(db, scopeOf(f), f.medicineId);
      expect(candidates.map((row) => row.expiresAt === null)).toEqual([false, true]);
      const plan = deps.inventory.planAllocation({
        candidates,
        requiredUnits: 15,
        scope: { organizationId: ORG_A, branchId: f.branchId, at: RECEIVED_AT },
      });
      expect(plan.allocations.map((a) => a.units)).toEqual([10, 5]);
    });
  });

  it('keeps the controlled-medicine witness rule on an untracked line', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'controlled', { controlled: true });
    const receipt = await inOrg(ORG_A, (db) =>
      draft(db, f, 'controlled', [{ packLevelId: f.stripId, unitsPerPack: 10, untracked: true }])
    );
    expect(await reason(() => inOrg(ORG_A, (db) => post(db, f, receipt.id)))).toContain(
      'CONTROLLED_WITNESS_REQUIRED'
    );
  });

  it('refuses to record one batch on an untracked lot', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'record');
    const lotId = await inOrg(ORG_A, async (db) => {
      const receipt = await draft(db, f, 'record', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true },
      ]);
      return (await post(db, f, receipt.id)).lines[0]!.inventoryLotId;
    });
    for (const input of [
      { batchNumber: 'ONE-STRIP' },
      { expiry: { printedExpiry: EXPIRY, precision: 'DAY' as const } },
    ]) {
      expect(
        await reason(() =>
          inOrg(ORG_A, (db) =>
            deps.record.recordUnrecordedBatch(db, scopeOf(f), { inventoryLotId: lotId, ...input })
          )
        )
      ).toContain('LOT_UNTRACKED');
    }
  });
});

describeIfDatabase('UR1 recall surfacing', () => {
  async function receiveUntracked(f: Fixture, label: string, packs = 2) {
    return inOrg(f.organizationId, async (db) => {
      const receipt = await draft(db, f, label, [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs },
      ]);
      return (await post(db, f, receipt.id)).lines[0]!.inventoryLotId;
    });
  }
  async function receiveTracked(f: Fixture, label: string, batch: string) {
    return inOrg(f.organizationId, async (db) => {
      const receipt = await draft(db, f, label, [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false, batchNumber: batch },
      ]);
      return (await post(db, f, receipt.id)).lines[0]!.inventoryLotId;
    });
  }

  it('lists untracked stock by branch and shelf, scoped to the tenant and the branch', async () => {
    const f1 = await fixture(ORG_A, BRANCH_A1, 'scope1');
    await receiveUntracked(f1, 'scope1', 2);
    // a second branch of the same organisation, same medicine
    const shelf2 = await inOrg(ORG_A, async (db) => {
      await branch(db, ORG_A, BRANCH_A2);
      return db.pharmacyStockLocation.create({
        data: {
          organizationId: ORG_A,
          branchId: BRANCH_A2,
          code: `B2-${tag('shelf')}`,
          name: 'Counter shelf',
          kind: 'STORE',
        },
      });
    });
    const f2 = { ...f1, branchId: BRANCH_A2, storeId: shelf2.id };
    await receiveUntracked(f2, 'scope2', 1);

    const all = await inOrg(ORG_A, (db) =>
      deps.stock.untrackedStockForMedicines(db, ORG_A, [f1.medicineId])
    );
    expect(
      all
        .get(f1.medicineId)!
        .map((row) => [row.branchId, row.locationName, row.onHandUnits])
        .sort()
    ).toEqual(
      [
        [BRANCH_A1, 'Main shelf', 20],
        [BRANCH_A2, 'Counter shelf', 10],
      ].sort()
    );
    const onlyBranch2 = await inOrg(ORG_A, (db) =>
      deps.stock.untrackedStockForMedicines(db, ORG_A, [f1.medicineId], [BRANCH_A2])
    );
    expect(onlyBranch2.get(f1.medicineId)!.map((row) => row.branchId)).toEqual([BRANCH_A2]);
    const none = await inOrg(ORG_A, (db) =>
      deps.stock.untrackedStockForMedicines(db, ORG_A, [f1.medicineId], [])
    );
    expect(none.size).toBe(0);
    // another tenant sees nothing of it, even by naming the medicine and the organisation
    const other = await inOrg(ORG_B, (db) =>
      deps.stock.untrackedStockForMedicines(db, ORG_A, [f1.medicineId])
    );
    expect(other.size).toBe(0);
    expect(
      await inOrg(ORG_B, (db) =>
        db.pharmacyInventoryLot.count({
          where: { medicineId: undefined, untracked: true } as never,
        })
      )
    ).toBe(0);
  });

  it('keeps a named-batch DRAP match MATCHED and reports untracked stock separately', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'drap');
    await receiveTracked(f, 'drap-b1', 'REC-1');
    await receiveTracked(f, 'drap-b2', 'REC-2');
    await receiveUntracked(f, 'drap-loose', 2);
    const queue = await inOrg(ORG_A, async (db) => {
      const scope = { organizationId: ORG_A, actorId: RECEIVER };
      const one = await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-ONE-${tag('a')}`,
        drapRegistrationNumber: f.registration,
        batchNumbers: ['REC-1'],
        reason: 'Contamination',
      });
      // two named batches that are every tracked batch of the medicine
      const both = await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-BOTH-${tag('b')}`,
        drapRegistrationNumber: f.registration,
        batchNumbers: ['REC-1', 'REC-2'],
        reason: 'Contamination',
      });
      expect(one.matchStatus).toBe('MATCHED');
      expect(both.matchStatus).toBe('MATCHED');
      return deps.drap.drapRecallReviewQueue(db, scope);
    });
    const rows = queue.pending.filter((row) => row.medicine?.id === f.medicineId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.matchStatus).toBe('MATCHED');
      // the named-batch match lists tracked batches only
      expect(row.batches.every((batch) => batch.batchNumber !== null)).toBe(true);
      expect(row.untrackedStock).toEqual([
        expect.objectContaining({
          branchId: BRANCH_A1,
          locationName: 'Main shelf',
          onHandUnits: 20,
        }),
      ]);
    }
  });

  it('confirming a named-batch recall leaves untracked stock untouched', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'confirm');
    await receiveTracked(f, 'c-b1', 'CONF-1');
    await receiveTracked(f, 'c-b2', 'CONF-2');
    const looseLot = await receiveUntracked(f, 'c-loose', 2);
    await inOrg(ORG_A, async (db) => {
      const scope = { organizationId: ORG_A, actorId: RECEIVER };
      const draftNotice = await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-CONFIRM-${tag('c')}`,
        drapRegistrationNumber: f.registration,
        batchNumbers: ['CONF-1', 'CONF-2'],
        reason: 'Sub-potent',
      });
      expect(draftNotice.matchStatus).toBe('MATCHED');
      await deps.drap.confirmDrapRecall(db, scope, draftNotice.id);
      const loose = await db.pharmacyInventoryLot.findFirstOrThrow({
        where: { organizationId: ORG_A, id: looseLot },
        include: { batch: true },
      });
      expect(loose.batch.state).toBe('ACTIVE');
      const balance = await db.pharmacyStockBalance.findFirstOrThrow({
        where: { organizationId: ORG_A, inventoryLotId: looseLot, disposition: 'AVAILABLE' },
      });
      expect(balance.onHandUnits).toBe(20);
      // and the recall notice still points staff at the loose stock
      const notice = await db.pharmacyRecallNotice.findFirstOrThrow({
        where: { organizationId: ORG_A, medicineId: f.medicineId },
      });
      const surfaced = await deps.stock.recallUntrackedStock(db, ORG_A, notice.id);
      expect(surfaced.map((row) => row.onHandUnits)).toEqual([20]);
    });
  });

  it('a medicine whose only stock is untracked is NO_MATCH for named batches, with the stock listed', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'only');
    await receiveUntracked(f, 'only', 1);
    const row = await inOrg(ORG_A, async (db) => {
      const scope = { organizationId: ORG_A, actorId: RECEIVER };
      await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-ONLY-${tag('d')}`,
        drapRegistrationNumber: f.registration,
        batchNumbers: ['NOT-OURS'],
        reason: 'Mislabelled',
      });
      const queue = await deps.drap.drapRecallReviewQueue(db, scope);
      return queue.pending.find((item) => item.medicine?.id === f.medicineId)!;
    });
    expect(row.matchStatus).toBe('NO_MATCH');
    expect(row.untrackedStock.map((item) => item.onHandUnits)).toEqual([10]);
  });
});

describeIfDatabase('UR1 review fixes', () => {
  async function receiveUntrackedAt(f: Fixture, label: string, packs = 2) {
    return inOrg(f.organizationId, async (db) => {
      const receipt = await draft(db, f, label, [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs },
      ]);
      return (await post(db, f, receipt.id)).lines[0]!.inventoryLotId;
    });
  }
  async function receiveTrackedAt(f: Fixture, label: string, batch: string) {
    return inOrg(f.organizationId, async (db) => {
      const receipt = await draft(db, f, label, [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: false, batchNumber: batch },
      ]);
      return (await post(db, f, receipt.id)).lines[0]!.inventoryLotId;
    });
  }
  async function secondBranch(f: Fixture): Promise<Fixture> {
    const shelf = await inOrg(ORG_A, async (db) => {
      await branch(db, ORG_A, BRANCH_A2);
      return db.pharmacyStockLocation.create({
        data: {
          organizationId: ORG_A,
          branchId: BRANCH_A2,
          code: `B2-${tag('rf')}`,
          name: 'Counter shelf',
          kind: 'STORE',
        },
      });
    });
    return { ...f, branchId: BRANCH_A2, storeId: shelf.id };
  }

  it('the recall review queue and recall untracked list are limited to the caller branches', async () => {
    const f1 = await fixture(ORG_A, BRANCH_A1, 'limit');
    await receiveUntrackedAt(f1, 'limit1', 2);
    const f2 = await secondBranch(f1);
    await receiveUntrackedAt(f2, 'limit2', 1);
    const noticeId = await inOrg(ORG_A, async (db) => {
      const scope = { organizationId: ORG_A, actorId: RECEIVER };
      await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-LIMIT-${tag('l')}`,
        drapRegistrationNumber: f1.registration,
        batchNumbers: ['NOT-OURS'],
        reason: 'Mislabelled',
      });
      const notice = await db.pharmacyRecallNotice.create({
        data: {
          organizationId: ORG_A,
          medicineId: f1.medicineId,
          reference: `RECALL-${tag('limit')}`,
          reason: 'Synthetic',
          createdById: RECEIVER,
        },
      });
      return notice.id;
    });
    const seen = async (branchIds?: string[]) =>
      inOrg(ORG_A, async (db) => {
        const scope = { organizationId: ORG_A, actorId: RECEIVER };
        const queue = await deps.drap.drapRecallReviewQueue(db, scope, branchIds);
        const row = queue.pending.find((item) => item.medicine?.id === f1.medicineId)!;
        const actions = await deps.stock.recallUntrackedStock(db, ORG_A, noticeId, branchIds);
        return {
          queue: row.untrackedStock.map((item) => item.branchId).sort(),
          actions: actions.map((item) => item.branchId).sort(),
        };
      });
    // a branch-limited safety user sees only their own branch
    expect(await seen([BRANCH_A2])).toEqual({ queue: [BRANCH_A2], actions: [BRANCH_A2] });
    expect(await seen([BRANCH_A1])).toEqual({ queue: [BRANCH_A1], actions: [BRANCH_A1] });
    // a user with no active branch sees none
    expect(await seen([])).toEqual({ queue: [], actions: [] });
    // an owner (no branch limit) sees every branch
    expect(await seen(undefined)).toEqual({
      queue: [BRANCH_A1, BRANCH_A2].sort(),
      actions: [BRANCH_A1, BRANCH_A2].sort(),
    });
  });

  it('posts an untracked line drafted on a pack version that was revised afterwards', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'revised');
    const receipt = await inOrg(ORG_A, (db) =>
      draft(db, f, 'revised', [{ packLevelId: f.stripId, unitsPerPack: 10, untracked: true }])
    );
    await inOrg(ORG_A, async (db) => {
      const v1 = await db.packLevel.findFirstOrThrow({
        where: { organizationId: ORG_A, id: f.stripId },
      });
      const revisedAt = new Date('2026-08-01T00:00:00.000Z');
      await db.packLevel.update({ where: { id: v1.id }, data: { effectiveTo: revisedAt } });
      await db.packLevel.create({
        data: {
          organizationId: ORG_A,
          presentationId: v1.presentationId,
          parentPackLevelId: v1.parentPackLevelId,
          versionGroupId: v1.versionGroupId,
          version: v1.version + 1,
          level: v1.level,
          unitsPerParent: v1.unitsPerParent,
          effectiveFrom: revisedAt,
        },
      });
    });
    // posting is at 2026-09-02, after the revision: eligibility is judged on the drafted version
    const posted = await inOrg(ORG_A, (db) => post(db, f, receipt.id));
    expect(posted.lines[0]!.batchExpiryComparison).toBe('SKIPPED_UNTRACKED');
    // and a box is still refused at posting, never trusted from the client
    const boxReceipt = await inOrg(ORG_A, (db) =>
      draft(db, f, 'revised-box', [{ packLevelId: f.boxId, unitsPerPack: 100, untracked: true }])
    );
    expect(await reason(() => inOrg(ORG_A, (db) => post(db, f, boxReceipt.id)))).toContain(
      'UNTRACKED_NOT_ELIGIBLE'
    );
  });

  it('closing a medicine-wide recall needs an acknowledgement from each branch holding untracked stock', async () => {
    const f1 = await fixture(ORG_A, BRANCH_A1, 'close');
    await receiveTrackedAt(f1, 'close-b1', 'CLOSE-1');
    await receiveTrackedAt(f1, 'close-b2', 'CLOSE-2');
    await receiveUntrackedAt(f1, 'close-loose1', 1);
    // a second branch that holds ONLY untracked stock of the medicine
    const f2 = await secondBranch(f1);
    await receiveUntrackedAt(f2, 'close-loose2', 1);
    const noticeId = await inOrg(ORG_A, async (db) => {
      const scope = { organizationId: ORG_A, actorId: RECEIVER };
      const alert = await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: `ALERT-CLOSE-${tag('c')}`,
        drapRegistrationNumber: f1.registration,
        batchNumbers: ['CLOSE-1', 'CLOSE-2'],
        reason: 'Sub-potent',
      });
      await deps.drap.confirmDrapRecall(db, scope, alert.id);
      return (
        await db.pharmacyRecallNotice.findFirstOrThrow({
          where: { organizationId: ORG_A, medicineId: f1.medicineId },
        })
      ).id;
    });
    const operations = await import('./inventory-operations');
    const ack = (branchId: string) =>
      inOrg(ORG_A, (db) =>
        operations.acknowledgeRecall(
          db,
          { organizationId: ORG_A, branchId, actorId: RECEIVER },
          noticeId
        )
      );
    const close = () =>
      inOrg(ORG_A, (db) =>
        operations.closeRecall(db, { organizationId: ORG_A, actorId: RECEIVER }, noticeId)
      );
    expect(await reason(close)).toContain('INVALID_STATE');
    await ack(BRANCH_A1);
    // the branch holding only untracked stock has not acknowledged yet
    expect(await reason(close)).toContain('INVALID_STATE');
    await ack(BRANCH_A2);
    expect(await reason(close)).toBe('ACCEPTED');
  });

  it('the recall action list says which branches acknowledged, and another organisation sees nothing', async () => {
    const f1 = await fixture(ORG_A, BRANCH_A1, 'ackrows');
    await receiveUntrackedAt(f1, 'ackrows1', 2);
    const f2 = await secondBranch(f1);
    await receiveUntrackedAt(f2, 'ackrows2', 1);
    const noticeId = await inOrg(ORG_A, async (db) => {
      const notice = await db.pharmacyRecallNotice.create({
        data: {
          organizationId: ORG_A,
          medicineId: f1.medicineId,
          reference: `RECALL-${tag('ackrows')}`,
          reason: 'Synthetic',
          createdById: RECEIVER,
        },
      });
      return notice.id;
    });
    const operations = await import('./inventory-operations');
    const list = (branchIds?: string[]) =>
      inOrg(ORG_A, (db) => deps.stock.recallUntrackedStock(db, ORG_A, noticeId, branchIds));
    const state = async (branchIds?: string[]) =>
      (await list(branchIds)).map((row) => [row.branchId, row.acknowledged, row.recallOpen]);
    expect(await state()).toEqual([
      [BRANCH_A1, false, true],
      [BRANCH_A2, false, true],
    ]);
    await inOrg(ORG_A, (db) =>
      operations.acknowledgeRecall(
        db,
        { organizationId: ORG_A, branchId: BRANCH_A1, actorId: RECEIVER },
        noticeId
      )
    );
    expect(await state()).toEqual([
      [BRANCH_A1, true, true],
      [BRANCH_A2, false, true],
    ]);
    // a branch-limited caller sees only their own branch
    expect(await state([BRANCH_A2])).toEqual([[BRANCH_A2, false, true]]);
    expect(await state([])).toEqual([]);
    // another organisation cannot read this notice or its stock, even by naming the ids
    expect(
      await inOrg(ORG_B, (db) => deps.stock.recallUntrackedStock(db, ORG_A, noticeId))
    ).toEqual([]);
    expect(
      await inOrg(ORG_B, (db) => deps.stock.recallUntrackedStock(db, ORG_B, noticeId))
    ).toEqual([]);
  });

  describe('acknowledging and closing a recall for a branch holding only untracked stock', () => {
    async function recallOf(f: Fixture, scope: 'batch' | 'medicine', lotId?: string) {
      return inOrg(ORG_A, async (db) => {
        const lot = lotId
          ? await db.pharmacyInventoryLot.findFirstOrThrow({
              where: { organizationId: ORG_A, id: lotId },
            })
          : null;
        const notice = await db.pharmacyRecallNotice.create({
          data: {
            organizationId: ORG_A,
            ...(scope === 'batch'
              ? { batchId: lot!.manufacturingBatchId }
              : { medicineId: f.medicineId }),
            reference: `RECALL-${tag('ackonly')}`,
            reason: 'Synthetic',
            createdById: RECEIVER,
          },
        });
        return notice.id;
      });
    }
    const ops = () => import('./inventory-operations');
    const ackAt = async (branchId: string, noticeId: string, organizationId = ORG_A) => {
      const operations = await ops();
      return inOrg(organizationId, (db) =>
        operations.acknowledgeRecall(db, { organizationId, branchId, actorId: RECEIVER }, noticeId)
      );
    };
    const closeNotice = async (noticeId: string) => {
      const operations = await ops();
      return inOrg(ORG_A, (db) =>
        operations.closeRecall(db, { organizationId: ORG_A, actorId: RECEIVER }, noticeId)
      );
    };
    const listed = (noticeId: string) =>
      inOrg(ORG_A, async (db) =>
        (await deps.stock.recallUntrackedStock(db, ORG_A, noticeId))
          .map((row) => row.branchId)
          .sort()
      );

    it('a batch recall: the branch holding only untracked stock can acknowledge what the screen lists', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'bscope');
      const lotId = await receiveTrackedAt(f1, 'bscope-t', 'BSCOPE-1');
      const f2 = await secondBranch(f1);
      await receiveUntrackedAt(f2, 'bscope-u', 1);
      const noticeId = await recallOf(f1, 'batch', lotId);
      // the screen lists the untracked-only branch as needing acknowledgement ...
      expect(await listed(noticeId)).toEqual([BRANCH_A2]);
      // ... so it must be able to acknowledge it
      expect(await reason(() => ackAt(BRANCH_A2, noticeId))).toBe('ACCEPTED');
      // nothing is quarantined, blocked or moved by an acknowledgement
      const state = await inOrg(ORG_A, async (db) => ({
        batch: await db.pharmacyManufacturingBatch.findFirstOrThrow({
          where: { organizationId: ORG_A, lots: { some: { id: lotId } } },
          select: { state: true },
        }),
        dispositions: await db.pharmacyStockBalance.findMany({
          where: { organizationId: ORG_A, branchId: BRANCH_A2 },
          select: { disposition: true, onHandUnits: true },
        }),
      }));
      expect(state.batch.state).toBe('ACTIVE');
      expect(state.dispositions.every((b) => b.disposition === 'AVAILABLE')).toBe(true);
    });

    it('a batch recall: closing needs exactly the branches holding the batch or listed untracked stock', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'bclose');
      const lotId = await receiveTrackedAt(f1, 'bclose-t', 'BCLOSE-1');
      const f2 = await secondBranch(f1);
      await receiveUntrackedAt(f2, 'bclose-u', 1);
      const noticeId = await recallOf(f1, 'batch', lotId);
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      await ackAt(BRANCH_A1, noticeId);
      // the listed branch has not acknowledged: closing still refuses
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      await ackAt(BRANCH_A2, noticeId);
      expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
    });

    it('a batch recall does not make a branch with no listed stock need to acknowledge', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'bnone');
      const lotId = await receiveTrackedAt(f1, 'bnone-t', 'BNONE-1');
      await secondBranch(f1);
      const noticeId = await recallOf(f1, 'batch', lotId);
      expect(await listed(noticeId)).toEqual([]);
      // a branch holding neither the batch nor untracked stock is refused
      expect(await reason(() => ackAt(BRANCH_A2, noticeId))).toContain('INVALID_STATE');
      await ackAt(BRANCH_A1, noticeId);
      expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
    });

    it('a medicine recall: untracked-only branch acknowledges, a branch with neither is refused', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'mscope');
      await receiveTrackedAt(f1, 'mscope-t', 'MSCOPE-1');
      const f2 = await secondBranch(f1);
      await receiveUntrackedAt(f2, 'mscope-u', 1);
      const noticeId = await recallOf(f1, 'medicine');
      expect(await listed(noticeId)).toEqual([BRANCH_A2]);
      expect(await reason(() => ackAt(BRANCH_A2, noticeId))).toBe('ACCEPTED');
      const f3 = await fixture(ORG_A, `${BRANCH_A1}_x`, 'mscope-other');
      expect(await reason(() => ackAt(f3.branchId, noticeId))).toContain('INVALID_STATE');
    });

    it("another organisation's stock never counts, and a closed recall is refused", async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'xorg');
      const lotId = await receiveTrackedAt(f1, 'xorg-t', 'XORG-1');
      const noticeId = await recallOf(f1, 'batch', lotId);
      // organisation B holds untracked stock of ITS OWN medicine at its own branch
      const fb = await fixture(ORG_B, `${BRANCH_A1}_b`, 'xorg-b');
      await receiveUntrackedAt(fb, 'xorg-bu', 1);
      expect(await reason(() => ackAt(fb.branchId, noticeId, ORG_B))).toContain('INVALID_STATE');
      expect(await reason(() => ackAt(fb.branchId, noticeId, ORG_A))).toContain('INVALID_STATE');
      await ackAt(BRANCH_A1, noticeId);
      await closeNotice(noticeId);
      expect(await reason(() => ackAt(BRANCH_A1, noticeId))).toContain('INVALID_STATE');
    });
  });

  it('records an informational note when the order shelf-life check is skipped for an untracked line', async () => {
    const f = await fixture(ORG_A, BRANCH_A1, 'shelf');
    const receiptId = await inOrg(ORG_A, async (db) => {
      const order = await db.pharmacyPurchaseOrder.create({
        data: {
          organizationId: ORG_A,
          branchId: f.branchId,
          reference: `PO-${tag('shelf')}`,
          status: 'SENT',
          supplierId: f.supplierId,
          createdByUserId: RECEIVER,
          lines: {
            create: {
              lineNumber: 1,
              medicineId: f.medicineId,
              packLevelId: f.stripId,
              orderedPacks: 5,
              canonicalUnitsPerPack: 10,
              orderedCanonicalUnits: 50,
              listPricePerPackMinor: 1_000,
              minimumExpiryDays: 180,
            },
          },
        },
        include: { lines: true },
      });
      const receipt = await draft(db, f, 'shelf', [
        { packLevelId: f.stripId, unitsPerPack: 10, untracked: true, packs: 5 },
      ]);
      await db.pharmacyGoodsReceipt.update({
        where: { id: receipt.id },
        data: {
          directPurchase: false,
          bypassReason: null,
          bypassApprovedByUserId: null,
          bypassApprovedAt: null,
          purchaseOrderId: order.id,
          lines: {
            update: {
              where: { id: receipt.lines[0]!.id },
              data: { purchaseOrderLineId: order.lines[0]!.id },
            },
          },
        },
      });
      return receipt.id;
    });
    const posted = await inOrg(ORG_A, (db) => post(db, f, receiptId));
    expect(posted.lines[0]!.batchExpiryComparison).toBe('SKIPPED_UNTRACKED');
    const line = await inOrg(ORG_A, (db) =>
      db.pharmacyGoodsReceiptLine.findFirstOrThrow({
        where: { organizationId: ORG_A, goodsReceiptId: receiptId },
      })
    );
    expect(line.gs1Warnings).toContain(deps.untracked.UNTRACKED_SHELF_LIFE_NOT_CHECKED);
    // informational only: no exception row was opened and the stock is on the shelf
    const exceptions = await inOrg(ORG_A, (db) =>
      db.pharmacyReceivingException.count({
        where: { organizationId: ORG_A, goodsReceiptId: receiptId },
      })
    );
    expect(exceptions).toBe(0);
  });
  describe('RC3 recall clarity and closing', () => {
    const operations = () => import('./inventory-operations');
    const ackAt = async (branchId: string, noticeId: string) =>
      inOrg(ORG_A, async (db) =>
        (await operations()).acknowledgeRecall(
          db,
          { organizationId: ORG_A, branchId, actorId: RECEIVER },
          noticeId
        )
      );
    const closeNotice = async (noticeId: string) =>
      inOrg(ORG_A, async (db) =>
        (await operations()).closeRecall(db, { organizationId: ORG_A, actorId: RECEIVER }, noticeId)
      );
    const medicineNotice = (f: Fixture) =>
      inOrg(
        ORG_A,
        async (db) =>
          (
            await db.pharmacyRecallNotice.create({
              data: {
                organizationId: ORG_A,
                medicineId: f.medicineId,
                reference: `RECALL-${tag('rc3')}`,
                reason: 'Synthetic',
                createdById: RECEIVER,
              },
            })
          ).id
      );

    it('lists untracked stock a confirmed medicine recall quarantined, and keeps the branch unacknowledged', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'rc3q');
      await receiveTrackedAt(f1, 'rc3q-t', 'RC3Q-1');
      // the second branch holds ONLY untracked stock of the medicine
      const f2 = await secondBranch(f1);
      await receiveUntrackedAt(f2, 'rc3q-u', 2);
      const noticeId = await inOrg(ORG_A, async (db) => {
        const scope = { organizationId: ORG_A, actorId: RECEIVER };
        const alert = await deps.drap.ingestDrapNotice(db, scope, 'MANUAL', {
          kind: 'RECALL',
          sourceReference: `ALERT-RC3Q-${tag('q')}`,
          drapRegistrationNumber: f1.registration,
          reason: 'Contamination',
        });
        expect(alert.matchStatus).toBe('MATCHED');
        await deps.drap.confirmDrapRecall(db, scope, alert.id);
        return (
          await db.pharmacyRecallNotice.findFirstOrThrow({
            where: { organizationId: ORG_A, medicineId: f1.medicineId },
          })
        ).id;
      });
      // confirming moved the untracked units out of AVAILABLE and into QUARANTINE
      const balances = await inOrg(ORG_A, (db) =>
        db.pharmacyStockBalance.findMany({
          where: {
            organizationId: ORG_A,
            branchId: BRANCH_A2,
            lot: { batch: { medicineId: f1.medicineId } },
          },
          select: { disposition: true, onHandUnits: true },
        })
      );
      expect(
        balances.filter((b) => b.disposition === 'AVAILABLE').every((b) => b.onHandUnits === 0)
      ).toBe(true);
      expect(balances.find((b) => b.disposition === 'QUARANTINE')?.onHandUnits).toBe(20);
      // the recall screen lists it as quarantined, never as "no untracked stock"
      const rows = await inOrg(ORG_A, (db) =>
        deps.stock.recallUntrackedStock(db, ORG_A, noticeId, [BRANCH_A2])
      );
      expect(rows).toEqual([
        expect.objectContaining({
          branchId: BRANCH_A2,
          onHandUnits: 0,
          quarantinedUnits: 20,
          acknowledged: false,
          recallOpen: true,
        }),
      ]);
      expect(deps.stock.untrackedUnitsLabels(rows[0]!)).toEqual([
        '20 units quarantined, check by hand',
      ]);
      // the ordinary stock reads still list only what is on hand (the inventory page is unchanged)
      const onHandOnly = await inOrg(ORG_A, (db) =>
        deps.stock.untrackedStockForMedicines(db, ORG_A, [f1.medicineId], [BRANCH_A2])
      );
      expect(onHandOnly.size).toBe(0);
      // the branch is not clear until it acknowledges: closing refuses, then accepts
      await ackAt(BRANCH_A1, noticeId);
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      expect(await reason(() => ackAt(BRANCH_A2, noticeId))).toBe('ACCEPTED');
      expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
    });

    it('never says every branch acknowledged while a branch holding tracked stock has not', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'rc3w');
      const trackedLot = await receiveTrackedAt(f1, 'rc3w-t', 'RC3W-1');
      // the second branch holds ONLY untracked stock of the medicine
      const f2 = await secondBranch(f1);
      await receiveUntrackedAt(f2, 'rc3w-u', 2);
      const noticeId = await inOrg(ORG_A, async (db) => {
        const lot = await db.pharmacyInventoryLot.findFirstOrThrow({
          where: { organizationId: ORG_A, id: trackedLot },
          select: { manufacturingBatchId: true },
        });
        return (
          await db.pharmacyRecallNotice.create({
            data: {
              organizationId: ORG_A,
              batchId: lot.manufacturingBatchId,
              reference: `RECALL-${tag('rc3w')}`,
              reason: 'Synthetic',
              createdById: RECEIVER,
            },
          })
        ).id;
      });
      const listed = (branchIds?: string[]) =>
        inOrg(ORG_A, (db) => deps.stock.recallUntrackedStock(db, ORG_A, noticeId, branchIds));
      // only the branch with UNTRACKED stock acknowledges
      await ackAt(BRANCH_A2, noticeId);
      const seenByB = await listed([BRANCH_A2]);
      expect(seenByB).toEqual([
        expect.objectContaining({ branchId: BRANCH_A2, acknowledged: true }),
      ]);
      expect(seenByB.every((row) => row.allBranchesAcknowledged === false)).toBe(true);
      // the close rule agrees: the tracked branch still has to acknowledge
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      // the owner's full list says the same
      expect((await listed()).every((row) => row.allBranchesAcknowledged === false)).toBe(true);
      // once the tracked branch acknowledges too, it is true, and closing is accepted
      await ackAt(BRANCH_A1, noticeId);
      expect((await listed([BRANCH_A2])).every((row) => row.allBranchesAcknowledged)).toBe(true);
      expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
    });

    it('an inactive branch never blocks closing, and an active one still does', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'rc3i');
      await receiveTrackedAt(f1, 'rc3i-1', 'RC3I-1');
      const f2 = await secondBranch(f1);
      await receiveTrackedAt(f2, 'rc3i-2', 'RC3I-2');
      const noticeId = await medicineNotice(f1);
      await ackAt(BRANCH_A1, noticeId);
      // the second branch is active and holds stock: it must acknowledge first
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      await inOrg(ORG_A, (db) =>
        db.pharmacyBranch.updateMany({
          where: { organizationId: ORG_A, id: BRANCH_A2 },
          data: { active: false },
        })
      );
      try {
        expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
      } finally {
        await inOrg(ORG_A, (db) =>
          db.pharmacyBranch.updateMany({
            where: { organizationId: ORG_A, id: BRANCH_A2 },
            data: { active: true },
          })
        );
      }
    });

    it('a recall whose stock sits only at an inactive branch can still be closed', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'rc3o');
      const f2 = await secondBranch(f1);
      await receiveTrackedAt(f2, 'rc3o-2', 'RC3O-1');
      const noticeId = await medicineNotice(f1);
      expect(await reason(() => closeNotice(noticeId))).toContain('INVALID_STATE');
      await inOrg(ORG_A, (db) =>
        db.pharmacyBranch.updateMany({
          where: { organizationId: ORG_A, id: BRANCH_A2 },
          data: { active: false },
        })
      );
      try {
        expect(await reason(() => closeNotice(noticeId))).toBe('ACCEPTED');
      } finally {
        await inOrg(ORG_A, (db) =>
          db.pharmacyBranch.updateMany({
            where: { organizationId: ORG_A, id: BRANCH_A2 },
            data: { active: true },
          })
        );
      }
    });

    it('lists stock sold since the recall for a branch holding only untracked stock', async () => {
      const f1 = await fixture(ORG_A, BRANCH_A1, 'rc3s');
      await receiveTrackedAt(f1, 'rc3s-t', 'RC3S-1');
      const f2 = await secondBranch(f1);
      const lotId = await receiveUntrackedAt(f2, 'rc3s-u', 2);
      const noticeId = await medicineNotice(f1);
      // one pack (ten units) leaves the untracked shelf after the recall was raised
      await inOrg(ORG_A, (db) =>
        db.pharmacyStockMovement.create({
          data: {
            organizationId: ORG_A,
            branchId: BRANCH_A2,
            inventoryLotId: lotId,
            stockLocationId: f2.storeId,
            kind: 'SALE',
            disposition: 'AVAILABLE',
            quantityUnits: -10,
            sealedPackDelta: -1,
            actorId: RECEIVER,
            reason: 'Sold since the recall',
            idempotencyKey: `rc3s-sale-${tag('s')}`,
          },
        })
      );
      const trace = (branchIds?: string[]) =>
        inOrg(ORG_A, async (db) => {
          const operations = await import('./inventory-operations');
          return operations.recallTrace(db, ORG_A, noticeId, branchIds);
        });
      const untrackedRow = (rows: Awaited<ReturnType<typeof trace>>) =>
        rows.filter((row) => row.branchId === BRANCH_A2);
      const all = untrackedRow(await trace());
      expect(all).toEqual([
        expect.objectContaining({
          branchId: BRANCH_A2,
          inventoryLotId: lotId,
          disposition: 'AVAILABLE',
          units: 10,
          soldUnits: 10,
        }),
      ]);
      // the same row for the person who works at that branch, and nothing for another branch
      expect(untrackedRow(await trace([BRANCH_A2]))).toEqual(all);
      expect(await trace([BRANCH_A2])).toHaveLength(1);
      expect(untrackedRow(await trace([BRANCH_A1]))).toEqual([]);
      expect(await trace([])).toEqual([]);
    });
  });
});
