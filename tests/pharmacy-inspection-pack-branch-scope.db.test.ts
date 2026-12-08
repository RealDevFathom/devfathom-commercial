// @vitest-environment node
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runtimeUrl, scopeAs } from './pharmacy-sop-capture-fixtures';

vi.mock('server-only', () => ({}));

/**
 * R29.1 — an inspection pack for one branch carries only that branch's
 * business records, under PostgreSQL as the restricted runtime role.
 *
 * Seeds two branches with separate orders, lots and recalls, plus a transfer,
 * owner-imported stock, branchless orders and recalls reached by actions alone.
 * Everything runs in one transaction that is rolled back.
 * Skips when no database URL is configured.
 */
const RUNTIME_URL = runtimeUrl();
const describeIfDatabase = RUNTIME_URL ? describe : describe.skip;

const run = Math.random().toString(36).slice(2, 10);
const id = (name: string) => `r291_${run}_${name}`;
const ORG = id('org');
const A = id('pb_a');
const B = id('pb_b');
const USER = id('user');
const VERIFIER = id('verifier');
const FROM = new Date('2026-11-01T00:00:00Z');
const TO = new Date('2026-11-30T23:59:59Z');
const AT = '2026-11-10T09:00:00Z';

let runtime: Client;

async function q(sql: string, params: unknown[] = []) {
  await runtime.query(sql, params);
}

async function seedBranch(branch: string, suffix: string) {
  await q(
    `INSERT INTO pharmacy_suppliers (id,"organizationId",name,authorized,"updatedAt")
     VALUES ($1,$2,$3,true,now())`,
    [id(`supplier_${suffix}`), ORG, `Supplier ${suffix}`]
  );
  await q(
    `INSERT INTO pharmacy_supplier_licences
       (id,"organizationId","supplierId","licenceType","licenceNumber","issuingAuthority",
        "issuedAt","expiresAt","verifiedAt","verifiedByUserId","recordedByUserId","createdAt")
     VALUES ($1,$2,$3,'DRUG_SALE','LIC-${suffix}','Synthetic authority',
             '2026-01-01','2030-01-01',$4,$5,$6,$4)`,
    [id(`licence_${suffix}`), ORG, id(`supplier_${suffix}`), AT, VERIFIER, USER]
  );
  await q(
    `INSERT INTO pharmacy_purchase_orders
       (id,"organizationId","branchId",reference,"supplierId","createdByUserId","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
    [id(`po_${suffix}`), ORG, branch, id(`PO-${suffix}`), id(`supplier_${suffix}`), USER, AT]
  );
  await q(
    `INSERT INTO pharmacy_manufacturing_batches
       (id,"organizationId","medicineId","batchNumber","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,now())`,
    [id(`batch_${suffix}`), ORG, id(`medicine_${suffix}`), `B-${suffix}`, AT]
  );
  await q(
    `INSERT INTO pharmacy_inventory_lots
       (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack",
        "supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,10,$6,$7,100,200,$8,now())`,
    [
      id(`lot_${suffix}`),
      ORG,
      branch,
      id(`batch_${suffix}`),
      id(`pack_${suffix}`),
      `Supplier ${suffix}`,
      `INV-${suffix}`,
      AT,
    ]
  );
  for (const [column, value, recall] of [
    ['batchId', id(`batch_${suffix}`), id(`recall_${suffix}`)],
    ['medicineId', id(`medicine_${suffix}`), id(`recall_medicine_${suffix}`)],
  ]) {
    await q(
      `INSERT INTO pharmacy_recall_notices
         (id,"organizationId","${column}",reference,reason,"createdById","createdAt")
       VALUES ($1,$2,$3,$1,'Synthetic recall',$4,$5)`,
      [recall, ORG, value, USER, AT]
    );
  }
}

async function seedMedicine(suffix: string) {
  await q(
    `INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily","updatedAt")
     VALUES ($1,$2,$3,'PHARMACEUTICAL',now())`,
    [id(`medicine_${suffix}`), ORG, `Synthetic medicine ${suffix}`]
  );
  await q(
    `INSERT INTO pharmacy_presentations (id,"organizationId","medicineId",presentation,"updatedAt")
     VALUES ($1,$2,$3,'Tablet',now())`,
    [id(`presentation_${suffix}`), ORG, id(`medicine_${suffix}`)]
  );
  await q(
    `INSERT INTO pharmacy_pack_levels
       (id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
     VALUES ($1,$2,$3,$4,1,'STRIP',10,'2026-01-01')`,
    [id(`pack_${suffix}`), ORG, id(`presentation_${suffix}`), id(`group_${suffix}`)]
  );
}

const recordIds = (section: { content: string } | undefined) =>
  (JSON.parse(section?.content ?? '[]') as { id: string }[]).map((record) => record.id).sort();

async function pack(branchId: string) {
  const { createInspectionPack } = await import('@/lib/pharmacy/inspection-pack');
  await scopeAs(runtime, ORG);
  const db = {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) =>
      (await runtime.query(sql, params)).rows,
  };
  const manifest = await createInspectionPack(db as never, { branchId, from: FROM, to: TO });
  const file = (name: string) => manifest.files.find((entry) => entry.path === `${name}.json`);
  return {
    licences: recordIds(file('supplier-warranties')),
    purchases: recordIds(file('purchases')),
    batches: recordIds(file('batches')),
    recalls: recordIds(file('recalls')),
  };
}

describeIfDatabase('R29.1 inspection pack branch scope under PostgreSQL', () => {
  beforeAll(async () => {
    runtime = new Client({ connectionString: RUNTIME_URL });
    await runtime.connect();
    await runtime.query('BEGIN');
    await scopeAs(runtime, null);
    await q(
      `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,"updatedAt")
       VALUES ($1,$1,$1,$1,'PHARMACY',now())`,
      [ORG]
    );
    await scopeAs(runtime, ORG);
    await q(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
       VALUES ($1,$2,'PHARMACY','Pharmacy',now())`,
      [id('department'), ORG]
    );
    for (const user of [USER, VERIFIER]) {
      await q(
        `INSERT INTO users (id,"organizationId",name,email,department,title,"updatedAt")
         VALUES ($1,$2,'Synthetic person',$3,'PHARMACY','Pharmacist',now())`,
        [user, ORG, `${user}@example.test`]
      );
    }
    for (const branch of [A, B]) {
      await q(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES ($1,$2,$1,$1,'1 Synthetic Road','Lahore','PB',now())`,
        [branch, ORG]
      );
    }
    await seedMedicine('a');
    await seedMedicine('b');
    // Stocked at neither branch.
    await seedMedicine('c');
    await seedBranch(A, 'a');
    await seedBranch(B, 'b');
    // An organization order with no branch, received only at branch B.
    await q(
      `INSERT INTO pharmacy_purchase_orders
         (id,"organizationId",reference,"supplierId","createdByUserId","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [id('po_central'), ORG, id('PO-central'), id('supplier_b'), USER, AT]
    );
    await q(
      `INSERT INTO pharmacy_goods_receipts
         (id,"organizationId","branchId",reference,"supplierId","purchaseOrderId","supplierInvoiceRef",
          "supplierInvoiceDate","warrantyEvidenceRef","receivedByUserId","receivedAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,'INV-central',$7,'warranty-central',$8,$7,now())`,
      [
        id('receipt_central'),
        ORG,
        B,
        id('GR-central'),
        id('supplier_b'),
        id('po_central'),
        AT,
        USER,
      ]
    );
    for (const suffix of ['unused', 'imported']) {
      await q(
        `INSERT INTO pharmacy_suppliers (id,"organizationId",name,authorized,"updatedAt")
         VALUES ($1,$2,$3,true,now())`,
        [id(`supplier_${suffix}`), ORG, `Supplier ${suffix}`]
      );
      await q(
        `INSERT INTO pharmacy_supplier_licences
           (id,"organizationId","supplierId","licenceType","licenceNumber","issuingAuthority",
            "issuedAt","expiresAt","verifiedAt","verifiedByUserId","recordedByUserId","createdAt")
         VALUES ($1,$2,$3,'DRUG_SALE',$4,'Synthetic authority','2026-01-01','2030-01-01',$5,$6,$7,$5)`,
        [
          id(`licence_${suffix}`),
          ORG,
          id(`supplier_${suffix}`),
          `LIC-${suffix}`,
          AT,
          VERIFIER,
          USER,
        ]
      );
    }
    // A branchless order never received anywhere must appear in neither pack.
    await q(
      `INSERT INTO pharmacy_purchase_orders
         (id,"organizationId",reference,"supplierId","createdByUserId","createdAt","updatedAt")
       VALUES ($1,$2,$1,$3,$4,$5,now())`,
      [id('po_unreceived'), ORG, id('supplier_unused'), USER, AT]
    );
    await q(
      `INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
       VALUES ($1,$2,$3,'ST','Store','STORE',now())`,
      [id('store_a'), ORG, A]
    );
    // The destination lot keeps the source supplier name, as receiveTransfer does.
    // Neither of these suppliers has an order or goods receipt at A.
    for (const [suffix, batch, supplierName, invoice, kind] of [
      ['transferred', 'b', 'Supplier b', 'INV-b:transfer:synthetic-line:0', 'TRANSFER_IN'],
      ['imported', 'a', 'Supplier imported', 'synthetic-opening-ref', 'RECEIPT'],
    ]) {
      await q(
        `INSERT INTO pharmacy_inventory_lots
           (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack",
            "supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","updatedAt")
         VALUES ($1,$2,$3,$4,$5,10,$6,$7,100,200,$8,now())`,
        [
          id(`lot_${suffix}`),
          ORG,
          A,
          id(`batch_${batch}`),
          id(`pack_${batch}`),
          supplierName,
          invoice,
          AT,
        ]
      );
      await q(
        `INSERT INTO pharmacy_stock_movements
           (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
            "quantityUnits","sealedPackDelta","actorId","idempotencyKey","occurredAt")
         VALUES ($1,$2,$3,$4,$5,$6,'AVAILABLE',10,1,$7,$1,$8)`,
        [id(`movement_${suffix}`), ORG, A, id(`lot_${suffix}`), id('store_a'), kind, USER, AT]
      );
    }
    // A recall of a medicine neither branch stocks, acknowledged at branch A only.
    await q(
      `INSERT INTO pharmacy_recall_notices
         (id,"organizationId","medicineId",reference,reason,"createdById","createdAt")
       VALUES ($1,$2,$3,$4,'Synthetic recall',$5,$6)`,
      [id('recall_ack'), ORG, id('medicine_c'), id('RC-ack'), USER, AT]
    );
    await q(
      `INSERT INTO pharmacy_recall_acknowledgements
         (id,"organizationId","recallNoticeId","branchId","actorId","createdAt")
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id('ack_a'), ORG, id('recall_ack'), A, USER, AT]
    );
    // A distinct recall with no acknowledgement or matching stock, visible through B's
    // historical quarantine action alone.
    await q(
      `INSERT INTO pharmacy_recall_notices
         (id,"organizationId","medicineId",reference,reason,"createdById","createdAt")
       VALUES ($1,$2,$3,$1,'Synthetic recall',$4,$5)`,
      [id('recall_quarantine'), ORG, id('medicine_c'), USER, AT]
    );
    await q(
      `INSERT INTO pharmacy_drap_ingests
         (id,"organizationId","sourceReference",adapter,kind,"payloadHash","matchStatus",
          "matchDetails","recallNoticeId","ingestedById","reviewStatus","reviewedById","reviewedAt")
       VALUES ($1,$2,$1,'MANUAL','RECALL','synthetic-hash','MATCHED','{}',$3,$4,'CONFIRMED',$5,$6)`,
      [id('ingest'), ORG, id('recall_quarantine'), USER, VERIFIER, AT]
    );
    await q(
      `INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
       VALUES ($1,$2,$3,'ST','Store','STORE',now())`,
      [id('store_b'), ORG, B]
    );
    for (const [movement, kind, disposition, units, packs] of [
      ['initial_b', 'RECEIPT', 'AVAILABLE', 10, 1],
      ['removed', 'ADJUSTMENT', 'AVAILABLE', -10, -1],
      ['held', 'ADJUSTMENT', 'QUARANTINE', 10, 1],
    ]) {
      await q(
        `INSERT INTO pharmacy_stock_movements
           (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
            "quantityUnits","sealedPackDelta","actorId","idempotencyKey","occurredAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$1,$11)`,
        [
          id(String(movement)),
          ORG,
          B,
          id('lot_b'),
          id('store_b'),
          kind,
          disposition,
          units,
          packs,
          USER,
          AT,
        ]
      );
    }
    await q(
      `INSERT INTO pharmacy_recall_quarantine_actions
         (id,"organizationId","ingestId","recallNoticeId","branchId","inventoryLotId",
          "stockLocationId","quantityUnits","removedMovementId","heldMovementId")
       VALUES ($1,$2,$3,$4,$5,$6,$7,10,$8,$9)`,
      [
        id('quarantine_b'),
        ORG,
        id('ingest'),
        id('recall_quarantine'),
        B,
        id('lot_b'),
        id('store_b'),
        id('removed'),
        id('held'),
      ]
    );
  });

  afterAll(async () => {
    if (!runtime) return;
    await runtime.query('ROLLBACK');
    await runtime.end();
  });

  it("keeps branch A's pack to branch A's suppliers, orders, batches and recalls", async () => {
    expect(await pack(A)).toEqual({
      licences: [id('licence_a'), id('licence_b'), id('licence_imported')].sort(),
      purchases: [id('po_a')],
      batches: [id('batch_a'), id('batch_b')].sort(),
      recalls: [
        id('recall_a'),
        id('recall_ack'),
        id('recall_b'),
        id('recall_medicine_a'),
        id('recall_medicine_b'),
      ].sort(),
    });
  });

  it("keeps branch B's pack to branch B's records, including the order it received", async () => {
    expect(await pack(B)).toEqual({
      licences: [id('licence_b')],
      purchases: [id('po_b'), id('po_central')].sort(),
      batches: [id('batch_b')],
      recalls: [id('recall_b'), id('recall_medicine_b'), id('recall_quarantine')].sort(),
    });
  });
});
