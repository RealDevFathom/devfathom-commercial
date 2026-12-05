import { expect } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, cashierId, adminId, medicines } = PHARMACY_E2E;

export const secondBranch = {
  id: 'branch_pharmacy_journey_7_reserve',
  name: 'Reserve Counter E2E',
  lotId: 'lot_pharmacy_journey_7_reserve',
  onHandUnits: 100,
} as const;

export function journeyDatabase(baseURL: string | undefined) {
  const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  const app = new URL(baseURL ?? '');
  if (app.protocol !== 'http:' || !localHosts.has(app.hostname)) {
    throw new Error('Journey 7 requires an explicitly configured loopback app.');
  }
  if (process.env.STAGING_DEMO_SEED === '1') {
    throw new Error('Journey 7 must never use the staging seed target.');
  }
  const database = resolvePharmacyE2eDatabaseUrl();
  const url = new URL(database);
  if (!localHosts.has(url.hostname)) {
    throw new Error('Journey 7 requires a loopback disposable database.');
  }
  if (!/(?:^|[-_])(?:e2e|test)(?:[-_]|$)/i.test(url.pathname.slice(1))) {
    throw new Error('Journey 7 requires a database name containing a test or e2e marker.');
  }
  return new Client({ connectionString: database });
}

/** Extend the existing synthetic counter corpus without changing the reusable seed. */
export async function seedJourney(db: Client) {
  const role = await db.query<{ restricted: boolean }>(
    'SELECT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_roles WHERE rolname=current_user'
  );
  expect(role.rows).toEqual([{ restricted: true }]);
  await db.query('BEGIN');
  try {
    // The jurisdiction catalog is platform-owned. Elevate only for this insert.
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
      (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules","prescriptionOnlyClasses",
       "prescriptionRetentionDays","controlledRegisterFlags","pharmacistCoverageRule","recordRetentionByClass")
      VALUES ('jurisdiction_pharmacy_journey_7','PHARMACY-JOURNEY-7-E2E',1,'2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`);
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', $1, true)",
      [organizationId]
    );
    await db.query(
      `INSERT INTO pharmacy_branches
        (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
      SELECT $1,"organizationId",'PJ7-RESERVE',$2,'Synthetic reserve branch',city,"provinceCode",now()
      FROM pharmacy_branches WHERE "organizationId"=$3 AND id=$4
      ON CONFLICT (id) DO NOTHING`,
      [secondBranch.id, secondBranch.name, organizationId, branchId]
    );
    // The cashier is rostered at both stores. No role or capability is changed.
    await db.query(
      `INSERT INTO pharmacy_branch_assignments
        (id,"organizationId","branchId","userId","updatedAt")
      VALUES ('pba_pharmacy_journey_7_reserve',$1,$2,$3,now())
      ON CONFLICT ("organizationId","branchId","userId") DO NOTHING`,
      [organizationId, secondBranch.id, cashierId]
    );
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
      (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",premises,
       "licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo","licenceEvidenceFileRef","permittedSchedules",
       "qualifiedPersonRegistration","qualifiedPersonValidFrom","qualifiedPersonValidTo","qualifiedPersonCoverageRosterRef",
       "fiscalStatus","retentionPolicy")
      SELECT 'regulatory_journey_7_' || id,"organizationId",id,1,'2026-09-01',"provinceCode",
        'jurisdiction_pharmacy_journey_7',jsonb_build_object('addressLine',"addressLine",'city',city),
        'PHARMACY','SYNTHETIC-JOURNEY-7','2026-09-01','2040-01-01','evidence://journey-7/licence',
        ARRAY['RX'],'QP-JOURNEY-7','2026-09-01','2040-01-01','evidence://journey-7/roster','REGISTERED','{}'
      FROM pharmacy_branches WHERE "organizationId"=$1 AND id IN ($2,$3) ON CONFLICT DO NOTHING`,
      [organizationId, branchId, secondBranch.id]
    );

    const reserveShelf = 'shelf_pharmacy_journey_7_reserve';
    await db.query(
      `INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
      SELECT $1,"organizationId",$2,'PJ7-SHELF','Reserve E2E shelf',kind,now()
      FROM pharmacy_stock_locations WHERE "organizationId"=$3 AND id=$4 ON CONFLICT (id) DO NOTHING`,
      [reserveShelf, secondBranch.id, organizationId, PHARMACY_E2E.stockLocationId]
    );
    await db.query(
      `UPDATE pharmacy_branches SET "defaultStockLocationId"=$1
      WHERE "organizationId"=$2 AND id=$3 AND "defaultStockLocationId" IS NULL`,
      [reserveShelf, organizationId, secondBranch.id]
    );
    await db.query(
      `INSERT INTO pharmacy_inventory_lots
        (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName",
         "supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedExpiresAt","receivedExpiryPrecision","updatedAt")
      SELECT $1,"organizationId",$2,"manufacturingBatchId","packLevelId","unitsPerPack",'Reserve E2E Supply',
        'JOURNEY-7-RESERVE',"unitCostMinor","printedMrpMinor","receivedExpiresAt","receivedExpiryPrecision",now()
      FROM pharmacy_inventory_lots
      WHERE "organizationId"=$3 AND "branchId"=$4 AND "manufacturingBatchId"=$5
      ON CONFLICT (id) DO NOTHING`,
      [secondBranch.lotId, secondBranch.id, organizationId, branchId, medicines.otc.batchId]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_movements
        (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
         "quantityUnits","sealedPackDelta","actorId","idempotencyKey")
      SELECT 'stock_pharmacy_journey_7_reserve',$1,$2,$3,$4,'RECEIPT','AVAILABLE',$5,1,$6,'journey-7-reserve-stock'
      WHERE NOT EXISTS (
        SELECT 1 FROM pharmacy_stock_movements WHERE "organizationId"=$1 AND "idempotencyKey"='journey-7-reserve-stock'
      )`,
      [
        organizationId,
        secondBranch.id,
        secondBranch.lotId,
        reserveShelf,
        secondBranch.onHandUnits,
        adminId,
      ]
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function stock(db: Client) {
  const { rows } = await db.query<{
    lotId: string;
    batchId: string;
    branch: string;
    units: number;
  }>(
    `SELECT l.id AS "lotId", l."manufacturingBatchId" AS "batchId", l."branchId" AS branch,
            b."onHandUnits" AS units
     FROM pharmacy_inventory_lots l
     JOIN pharmacy_stock_balances b ON b."organizationId"=l."organizationId" AND b."inventoryLotId"=l.id
     JOIN pharmacy_branches branch ON branch."organizationId"=l."organizationId" AND branch.id=l."branchId"
     WHERE l."organizationId"=$1 AND l."manufacturingBatchId" IN ($2,$3)
       AND l."branchId" IN ($4,$5) AND b.disposition='AVAILABLE'
       AND b."stockLocationId"=branch."defaultStockLocationId"`,
    [organizationId, medicines.otc.batchId, medicines.syrup.batchId, branchId, secondBranch.id]
  );
  expect(rows).toHaveLength(3);
  const units = (batchId: string, branch: string) => {
    const matches = rows.filter((row) => row.batchId === batchId && row.branch === branch);
    expect(matches).toHaveLength(1);
    return { lotId: matches[0]!.lotId, units: matches[0]!.units };
  };
  return {
    returned: units(medicines.otc.batchId, branchId),
    kept: units(medicines.syrup.batchId, branchId),
    reserve: units(medicines.otc.batchId, secondBranch.id),
  };
}

export async function paidSale(db: Client, receipt: number, device: string) {
  const { rows } = await db.query<{
    saleId: string;
    tenderId: string;
    drawerId: string;
    openingFloatMinor: number;
    actorId: string;
    status: string;
    type: string;
    amountMinor: number;
    cashReceivedMinor: number;
    changeGivenMinor: number;
  }>(
    `SELECT s.id AS "saleId", t.id AS "tenderId", d.id AS "drawerId", d."openingFloatMinor", t."actorId",
            s.status, t.type, t."amountMinor", t."cashReceivedMinor", t."changeGivenMinor"
     FROM pharmacy_sales s
     JOIN pharmacy_tenders t ON t."organizationId"=s."organizationId" AND t."saleId"=s.id AND t."branchId"=s."branchId"
     JOIN pharmacy_drawer_sessions d ON d."organizationId"=t."organizationId" AND d.id=t."drawerSessionId"
       AND d."branchId"=t."branchId" AND d."deviceId"=t."deviceId"
     WHERE s."organizationId"=$1 AND s."branchId"=$2 AND s."receiptNumber"=$3
       AND s."receiptDeviceId"=$4 AND s."createdByUserId"=$5`,
    [organizationId, branchId, receipt, device, cashierId]
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

export async function refundEffects(db: Client, sale: Awaited<ReturnType<typeof paidSale>>) {
  const returns = await db.query(
    `SELECT l."medicineId", r."branchId", r."actorId", rl."inventoryLotId", rl."stockLocationId",
              rl."canonicalUnits", m.kind, m.disposition, m."quantityUnits"
       FROM pharmacy_sale_returns r
       JOIN pharmacy_sale_return_lines rl ON rl."organizationId"=r."organizationId" AND rl."returnId"=r.id
       JOIN pharmacy_sale_lines l ON l."organizationId"=rl."organizationId" AND l.id=rl."saleLineId"
       JOIN pharmacy_stock_movements m ON m."organizationId"=rl."organizationId" AND m.id=rl."stockMovementId"
       WHERE r."organizationId"=$1 AND r."originalSaleId"=$2`,
    [organizationId, sale.saleId]
  );
  const refunds = await db.query(
    `SELECT "branchId","actorId","originalTenderId","drawerSessionId","amountMinor"
       FROM pharmacy_refunds WHERE "organizationId"=$1 AND "saleId"=$2`,
    [organizationId, sale.saleId]
  );
  const drawer = await db.query(
    `SELECT m.kind, m."amountMinor", m."actorId"
       FROM pharmacy_drawer_movements m
       JOIN pharmacy_drawer_sessions d ON d."organizationId"=m."organizationId" AND d.id=m."drawerSessionId"
       WHERE d."organizationId"=$1 AND d."branchId"=$2 AND d.id=$3
       ORDER BY m."createdAt", m.id`,
    [organizationId, branchId, sale.drawerId]
  );
  return { returns: returns.rows, refunds: refunds.rows, drawer: drawer.rows };
}

export async function returnAudit(db: Client, lotId: string, tenderId: string) {
  const { rows } = await db.query(
    `SELECT "actorId", action, outcome, metadata, input->>'managerPin' = '[REDACTED]' AS "pinRedacted"
     FROM audit_logs WHERE "organizationId"=$1 AND action='pharmacySales.returnAndRefund'
       AND input->>'lotId'=$2 AND input->'refund'->>'originalTenderId'=$3
     ORDER BY "createdAt", id`,
    [organizationId, lotId, tenderId]
  );
  return rows;
}
