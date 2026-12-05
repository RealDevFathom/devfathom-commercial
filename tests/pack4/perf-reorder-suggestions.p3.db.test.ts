// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { Client, escapeIdentifier } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import { planReorderDrafts, readReorderFacts } from '@/lib/pharmacy/reorder-drafts';
import { scopeAs } from '../pharmacy-sop-capture-fixtures';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const main = 'p3_' + randomUUID();
const other = 'p3_' + randomUUID();
const noise = 'p3_' + randomUUID();
const policy = { windowDays: 10, coverDays: 5 };
const readAt = new Date('2026-04-15T12:00:00Z');

describe.skipIf(!runtimeUrl)('P3 branch reorder suggestions', () => {
  const client = new Client({ connectionString: ownerUrl ?? runtimeUrl });
  let plans: { text: string; ms: number }[] = [];

  async function seed(org: string, count: number, sold: number, bulk = 0) {
    await scopeAs(client, org, org + '_branch');
    const insert = (sql: string) => client.query(sql, [org]);
    await insert(`INSERT INTO organizations (id,slug,"legalName","displayName",vertical,"updatedAt")
      VALUES ($1,$1,$1,$1,'PHARMACY',now())`);
    await insert(`INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
      VALUES ($1||'_branch',$1,'P3','Synthetic branch','Fixture road','Fixture city','PB',now())`);
    const medicines = await client.query(
      `INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily","updatedAt")
      SELECT $1||'_m'||i,$1,'Fixture '||i,'PHARMACEUTICAL',now() FROM generate_series(1,$2::int) AS i`,
      [org, count]
    );
    expect(medicines.rowCount).toBe(count);
    await insert(`INSERT INTO pharmacy_presentations (id,"organizationId","medicineId",presentation,"updatedAt")
      SELECT $1||'_pr'||i,$1,$1||'_m'||i,'Tablet',now() FROM generate_series(1,2) AS i`);
    await insert(`INSERT INTO pharmacy_pack_levels (id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
      SELECT $1||'_pk'||i,$1,$1||'_pr'||i,$1||'_grp'||i,1,'STRIP',10,'2026-01-01' FROM generate_series(1,2) AS i`);
    await insert(`INSERT INTO pharmacy_sales (id,"organizationId","branchId",status,"createdByUserId","completedAt","updatedAt")
      VALUES ($1||'_sale',$1,$1||'_branch','COMPLETED',$1||'_actor','2026-04-14',now())`);
    await client.query(
      `INSERT INTO pharmacy_sale_lines (id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","idempotencyKey")
      SELECT $1||'_sl'||i,$1,$1||'_branch',$1||'_sale',$1||'_m'||i,$1||'_pr'||i,$1||'_pk'||i,'UNIT',qty,1,qty,2,qty*2,2,1,$1||'_sl'||i
      FROM (VALUES (1,$2::int),(2,5)) AS lines(i,qty)`,
      [org, sold]
    );
    await insert(`INSERT INTO pharmacy_suppliers (id,"organizationId",name,authorized,"updatedAt")
      VALUES ($1||'_supplier',$1,'Fixture supplier',true,now())`);
    await insert(`INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
      VALUES ($1||'_dept',$1,'PHARMACY','Pharmacy',now())`);
    await insert(`INSERT INTO users (id,"organizationId",name,email,department,title,"updatedAt")
      SELECT $1||suffix,$1,'Fixture staff',$1||suffix||'@example.test','PHARMACY','Fixture',now()
      FROM (VALUES ('_actor'),('_verifier')) AS staff(suffix)`);
    await insert(`INSERT INTO pharmacy_supplier_licences (id,"organizationId","supplierId","licenceType","licenceNumber","issuingAuthority","issuedAt","expiresAt","verifiedAt","verifiedByUserId","recordedByUserId")
      VALUES ($1||'_lic',$1,$1||'_supplier','DRUG_SALE','P3','Fixture authority','2025-01-01',now()+interval '1 year',now(),$1||'_verifier',$1||'_actor')`);
    await insert(`INSERT INTO pharmacy_purchase_orders (id,"organizationId","branchId",reference,"supplierId",status,"approvedAt","approvedByUserId","createdByUserId","updatedAt")
      VALUES ($1||'_po',$1,$1||'_branch','P3',$1||'_supplier','APPROVED','2026-04-10',$1||'_verifier',$1||'_actor',now())`);
    await insert(`INSERT INTO pharmacy_purchase_order_lines (id,"organizationId","purchaseOrderId","lineNumber","medicineId","packLevelId","orderedPacks","canonicalUnitsPerPack","orderedCanonicalUnits","listPricePerPackMinor","leadTimeDays")
      VALUES ($1||'_pol',$1,$1||'_po',1,$1||'_m1',$1||'_pk1',1,10,10,200,5)`);
    await insert(`INSERT INTO pharmacy_manufacturing_batches (id,"organizationId","medicineId","batchNumber","updatedAt")
      VALUES ($1||'_batch',$1,$1||'_m1','P3',now())`);
    await insert(`INSERT INTO pharmacy_inventory_lots (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","updatedAt")
      VALUES ($1||'_lot',$1,$1||'_branch',$1||'_batch',$1||'_pk1',10,'Fixture supplier','P3',1,2,'2026-04-01',now())`);
    await insert(`INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
      VALUES ($1||'_store',$1,$1||'_branch','P3','Fixture store','STORE',now())`);
    await insert(`INSERT INTO pharmacy_stock_movements (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,"quantityUnits","sealedPackDelta","actorId","idempotencyKey","occurredAt")
      VALUES ($1||'_move',$1,$1||'_branch',$1||'_lot',$1||'_store','RECEIPT','AVAILABLE',10,1,$1||'_actor','P3','2026-04-01')`);
  
    // Catalog-scale demand for medicines 3..bulk+2. Each has a completed in-window sale,
    // a safety stock, an approved order line, a batch, a lot and received stock covering
    // its target, so the query reads every table but the plan output stays unchanged.
    if (bulk > 0) {
      const generate = (sql: string) => client.query(sql, [org, bulk]);
      await generate(`INSERT INTO pharmacy_sales (id,"organizationId","branchId",status,"createdByUserId","completedAt","updatedAt")
        SELECT $1||'_bsale'||g,$1,$1||'_branch','COMPLETED',$1||'_actor','2026-04-14',now() FROM generate_series(1,50) AS g WHERE $2::int>0`);
      await generate(`INSERT INTO pharmacy_sale_lines (id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","idempotencyKey")
        SELECT $1||'_bsl'||i,$1,$1||'_branch',$1||'_bsale'||(i%50+1),$1||'_m'||(i+2),$1||'_pr1',$1||'_pk1','UNIT',10,1,10,2,20,2,1,$1||'_bsl'||i
        FROM generate_series(1,$2::int) AS i`);
      await generate(`INSERT INTO pharmacy_safety_stocks (id,"organizationId","branchId","medicineId","safetyStockUnits","approvedByUserId","approvedAt","updatedAt")
        SELECT $1||'_bss'||i,$1,$1||'_branch',$1||'_m'||(i+2),3,$1||'_verifier','2026-04-01',now() FROM generate_series(1,$2::int) AS i`);
      await generate(`INSERT INTO pharmacy_purchase_order_lines (id,"organizationId","purchaseOrderId","lineNumber","medicineId","packLevelId","orderedPacks","canonicalUnitsPerPack","orderedCanonicalUnits","listPricePerPackMinor","leadTimeDays")
        SELECT $1||'_bpol'||i,$1,$1||'_po',i+1,$1||'_m'||(i+2),$1||'_pk1',1,10,10,200,5 FROM generate_series(1,$2::int) AS i`);
      await generate(`INSERT INTO pharmacy_manufacturing_batches (id,"organizationId","medicineId","batchNumber","updatedAt")
        SELECT $1||'_bbatch'||i,$1,$1||'_m'||(i+2),'P3',now() FROM generate_series(1,$2::int) AS i`);
      await generate(`INSERT INTO pharmacy_inventory_lots (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","updatedAt")
        SELECT $1||'_blot'||i,$1,$1||'_branch',$1||'_bbatch'||i,$1||'_pk1',10,'Fixture supplier','P3',1,2,'2026-04-01',now() FROM generate_series(1,$2::int) AS i`);
      await generate(`INSERT INTO pharmacy_stock_movements (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,"quantityUnits","sealedPackDelta","actorId","idempotencyKey","occurredAt")
        SELECT $1||'_bmove'||i,$1,$1||'_branch',$1||'_blot'||i,$1||'_store','RECEIPT','AVAILABLE',100,10,$1||'_actor','P3b'||i,'2026-04-01' FROM generate_series(1,$2::int) AS i`);
    }
  }

  async function facts(org: string, measure = false) {
    await scopeAs(client, org, org + '_branch');
    const db = {
      async $queryRaw(statement: Prisma.Sql) {
        if (measure) {
          for (let i = 0; i < 5; i++) {
            const result = await client.query<{ 'QUERY PLAN': string }>(
              'EXPLAIN (ANALYZE, BUFFERS) ' + statement.text,
              statement.values
            );
            const text = result.rows.map((row) => row['QUERY PLAN']).join('\n');
            const match = /Execution Time: ([\d.]+) ms/.exec(text);
            if (!match) throw new Error('Missing execution time in reorder plan');
            plans.push({ text, ms: Number(match[1]) });
          }
        }
        return (await client.query(statement.text, statement.values)).rows;
      },
    };
    return readReorderFacts(
      db as Parameters<typeof readReorderFacts>[0],
      { organizationId: org, branchId: org + '_branch' },
      policy,
      readAt
    );
  }

  beforeAll(async () => {
    await client.connect();
    await client.query('BEGIN');
    const {
      rows: [roles],
    } = await client.query(`SELECT current_setting('server_version_num')::int AS version,
      r.rolsuper OR r.rolbypassrls AS privileged, o.rolsuper OR o.rolbypassrls AS privileged_owner
      FROM pg_roles r, pg_roles o WHERE r.rolname=current_user AND o.oid=(SELECT relowner FROM pg_class WHERE oid='pharmacy_medicines'::regclass)`);
    expect(roles.version).toBeGreaterThanOrEqual(160000);
    expect(roles.version).toBeLessThan(170000);
    expect(roles.privileged || roles.privileged_owner).toBe(false);
    await seed(main, 26000, 41, 4000);
    await seed(other, 1000, 29, 300);
    // Other businesses' rows, so the tested branch is a small slice of every table.
    await seed(noise, 30000, 7, 28000);
    // An optional fixture owner can refresh catalog statistics in the same rollback-only transaction.
    if (ownerUrl) {
      for (const table of [
        'pharmacy_medicines',
        'pharmacy_sales',
        'pharmacy_sale_lines',
        'pharmacy_safety_stocks',
        'pharmacy_stock_balances',
        'pharmacy_inventory_lots',
        'pharmacy_manufacturing_batches',
        'pharmacy_purchase_orders',
        'pharmacy_purchase_order_lines',
      ])
        await client.query('ANALYZE ' + table);
      await client.query(
        'SET LOCAL ROLE ' + escapeIdentifier(decodeURIComponent(new URL(runtimeUrl!).username))
      );
    }
    await client.query('SET LOCAL row_security = on');
    await scopeAs(client, main, main + '_branch');
    const guard =
      await client.query(`SELECT NOT (r.rolsuper OR r.rolbypassrls) AND r.oid <> c.relowner
      AND row_security_active(c.oid) AND current_setting('app.is_platform_admin')='false' AS restricted
      FROM pg_roles r CROSS JOIN pg_class c WHERE r.rolname=current_user AND c.oid='pharmacy_medicines'::regclass`);
    expect(guard.rows).toEqual([{ restricted: true }]);
  }, 120000);

  afterAll(async () => {
    try {
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('plans the branch sample from recorded sales, stock and approved order terms', async () => {
    const plan = planReorderDrafts(await facts(main), policy);
    expect(plan.drafts).toHaveLength(1);
    expect(plan.drafts[0]).toMatchObject({
      supplierId: main + '_supplier',
      listValueMinor: 600,
      lines: [
        {
          medicineId: main + '_m1',
          soldUnits: 41,
          targetUnits: 41,
          onHandUnits: 10,
          inboundUnits: 10,
          shortfallUnits: 21,
          suggestedPacks: 3,
        },
      ],
    });
    expect(plan.unassigned).toEqual([
      {
        medicineId: main + '_m2',
        medicineName: 'Fixture 2',
        reason: 'NO_DISTRIBUTOR',
        shortfallUnits: 6,
      },
    ]);
  });

  it('reads only the second business catalog and reorder facts in its own scope', async () => {
    const rows = await facts(other);
    expect(rows.map((row) => [row.medicineId, row.soldUnits])).toEqual([
      [other + '_m2', 5],
      [other + '_m1', 29],
    ]);
    const visible = await client.query(
      `SELECT count(*)::int AS total, bool_and("organizationId"=$1) AS own FROM pharmacy_medicines`,
      [other]
    );
    expect(visible.rows).toEqual([{ total: 1000, own: true }]);
  });

  describe('five runtime query plans', () => {
    beforeAll(async () => {
      plans = [];
      await facts(main, true);
      expect(plans).toHaveLength(5);
      plans.sort((a, b) => a.ms - b.ms);
      console.info(
        'P3 execution times (ms)',
        plans.map((plan) => plan.ms),
        '\n' + plans[2].text
      );
    }, 120000);

    it('avoids a sequential scan of the catalog, sales, stock and order tables on every run', () => {
      for (const plan of plans)
        expect(plan.text).not.toMatch(
          /Seq Scan on (?:public\.)?pharmacy_(?:medicines|sale_lines|stock_balances|inventory_lots|purchase_order_lines)\b/
        );
    });
    it('keeps median database execution time below 1500 ms', () => {
      expect(plans[2].ms).toBeLessThan(1500);
    });
  });
});
