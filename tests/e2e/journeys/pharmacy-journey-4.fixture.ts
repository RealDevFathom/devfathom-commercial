import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, cashierId, adminId, medicines } = PHARMACY_E2E;
export const otherBranchId = 'branch_pharmacy_journey_4_other';
const otherLocationId = 'stock_location_pharmacy_journey_4_other';
const otherLotId = 'lot_pharmacy_journey_4_other';
export const otherBranchUnits = medicines.otc.unitsPerPack;
export const walletDestination = 'Journey 4 synthetic till';
export const payerName = 'Journey Four Synthetic Payer';

export function assertLocalApp(baseURL: string | undefined) {
  if (
    !baseURL ||
    new URL(baseURL).origin !== baseURL ||
    !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(baseURL)
  ) {
    throw new Error('Journey 4 requires a loopback HTTP Playwright baseURL.');
  }
}

async function inFixtureDb<T>(run: (db: Client) => Promise<T>): Promise<T> {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('Journey 4 is local only.');
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  if (!['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
    throw new Error('Journey 4 requires disposable loopback PostgreSQL.');
  }
  const db = new Client({ connectionString });
  await db.connect();
  try {
    const role = await db.query<{ privileged: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user'
    );
    if (role.rows[0]?.privileged !== false) throw new Error('Use the non-bypass runtime role.');
    await db.query('BEGIN');
    // The fixture and its assertions must see both branches. The app continues
    // to use the real cashier session, assigned only to the first branch.
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'true', true), set_config('app.current_organization_id', $1, true)",
      [organizationId]
    );
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } finally {
    await db.end();
  }
}

/** Extend the existing synthetic counter seed, without changing its cashier's grants. */
export async function prepareJourney() {
  return inFixtureDb(async (db) => {
    await db.query(
      `INSERT INTO pharmacy_jurisdiction_rule_sets
        (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules","prescriptionOnlyClasses",
         "prescriptionRetentionDays","controlledRegisterFlags","pharmacistCoverageRule","recordRetentionByClass")
       VALUES ('rules_pharmacy_journey_4','PHARMACY-JOURNEY-4',1,'2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`
    );
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
       (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",
        premises,"licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo","licenceEvidenceFileRef",
        "permittedSchedules","qualifiedPersonRegistration","qualifiedPersonValidFrom","qualifiedPersonValidTo",
        "qualifiedPersonCoverageRosterRef","fiscalStatus","retentionPolicy")
       SELECT 'regulatory_pharmacy_journey_4',"organizationId",id,1,'2026-09-01',"provinceCode",'rules_pharmacy_journey_4',
        jsonb_build_object('addressLine',"addressLine",'city',city),'PHARMACY','SYNTHETIC-JOURNEY-4','2026-09-01','2040-01-01',
        'evidence://journey-4/licence',ARRAY['RX'],'QP-SYNTHETIC-JOURNEY-4','2026-09-01','2040-01-01',
        'evidence://journey-4/roster','REGISTERED','{}'
       FROM pharmacy_branches WHERE "organizationId"=$1 AND id=$2
       AND NOT EXISTS (SELECT 1 FROM pharmacy_branch_regulatory_profiles WHERE "organizationId"=$1 AND "branchId"=$2)`,
      [organizationId, branchId]
    );
    const wallet = await db.query(
      `UPDATE pharmacy_branches SET "manualPaymentSettings"=$3::jsonb,
        "manualPaymentRevision"="manualPaymentRevision"+1 WHERE "organizationId"=$1 AND id=$2`,
      [organizationId, branchId, JSON.stringify({ JAZZCASH: { destination: walletDestination } })]
    );
    if (wallet.rowCount !== 1) throw new Error('Run the existing pharmacy E2E seed first.');

    await db.query(
      `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
       VALUES ($1,$2,'PCE-J4','Journey 4 Other Branch','Synthetic Address','Lahore','PB',now())
       ON CONFLICT (id) DO NOTHING`,
      [otherBranchId, organizationId]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations
       (id,"organizationId","branchId",code,name,kind,"updatedAt")
       VALUES ($1,$2,$3,'STORE-J4','Journey 4 Stock','STORE',now()) ON CONFLICT (id) DO NOTHING`,
      [otherLocationId, organizationId, otherBranchId]
    );
    await db.query(
      `INSERT INTO pharmacy_inventory_lots
       (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack",
        "supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedExpiresAt",
        "receivedExpiryPrecision","receivedAt","updatedAt")
       SELECT $1,"organizationId",$2,"manufacturingBatchId","packLevelId","unitsPerPack",
        'Journey 4 Synthetic Supplier','J4-STOCK',"unitCostMinor","printedMrpMinor","receivedExpiresAt",
        "receivedExpiryPrecision","receivedAt",now()
       FROM pharmacy_inventory_lots WHERE "organizationId"=$3 AND "branchId"=$4 AND "manufacturingBatchId"=$5
       ON CONFLICT (id) DO NOTHING`,
      [otherLotId, otherBranchId, organizationId, branchId, medicines.otc.batchId]
    );
    // The balance is a projection. Seed it with one receipt, not a direct balance write.
    await db.query(
      `INSERT INTO pharmacy_stock_movements
       (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
        "quantityUnits","sealedPackDelta","actorId","idempotencyKey")
       SELECT 'movement_pharmacy_journey_4_other',$1,$2,$3,$4,'RECEIPT','AVAILABLE',$5,1,$6,'journey-4-other-receipt'
       WHERE NOT EXISTS (SELECT 1 FROM pharmacy_stock_movements WHERE "organizationId"=$1 AND "idempotencyKey"='journey-4-other-receipt')`,
      [organizationId, otherBranchId, otherLotId, otherLocationId, otherBranchUnits, adminId]
    );
    const clock = await db.query<{ since: Date }>('SELECT clock_timestamp() AS since');
    return clock.rows[0]!.since;
  });
}

export async function readJourney(since: Date) {
  return inFixtureDb(async (db) => {
    const branches = [branchId, otherBranchId];
    const stock = await db.query<{ branchId: string; onHandUnits: number }>(
      `SELECT b."branchId", b."onHandUnits" FROM pharmacy_stock_balances b
       JOIN pharmacy_inventory_lots l ON l."organizationId"=b."organizationId" AND l.id=b."inventoryLotId"
       WHERE b."organizationId"=$1 AND b."branchId"=ANY($2) AND l."manufacturingBatchId"=$3
         AND b."stockLocationId"=ANY($4) AND b.disposition='AVAILABLE'
       ORDER BY array_position($2, b."branchId")`,
      [
        organizationId,
        branches,
        medicines.otc.batchId,
        [PHARMACY_E2E.stockLocationId, otherLocationId],
      ]
    );
    const sales = await db.query<{
      id: string;
      branchId: string;
      status: string;
      receiptNumber: number | null;
    }>(
      `SELECT id,"branchId",status,"receiptNumber" FROM pharmacy_sales
       WHERE "organizationId"=$1 AND "branchId"=ANY($2) AND "createdByUserId"=$3 AND "createdAt">=$4
       ORDER BY "createdAt",id`,
      [organizationId, branches, cashierId, since]
    );
    const ids = sales.rows.map(({ id }) => id);
    const tenders = await db.query<{ saleId: string; type: string; amountMinor: number }>(
      `SELECT "saleId",type,"amountMinor","cashReceivedMinor","changeGivenMinor",provider,"providerRef",
        "payerName","confirmedById","actorId","branchId"
       FROM pharmacy_tenders WHERE "organizationId"=$1 AND "saleId"=ANY($2)
       ORDER BY type,"createdAt",id`,
      [organizationId, ids]
    );
    const drawer = await db.query(
      `SELECT t."saleId",m."amountMinor",m."actorId" FROM pharmacy_drawer_movements m
       JOIN pharmacy_tenders t ON t."organizationId"=m."organizationId" AND t."drawerSessionId"=m."drawerSessionId"
       WHERE t."organizationId"=$1 AND t."saleId"=ANY($2) AND m.kind='CASH_SALE'
       ORDER BY m."createdAt",m.id`,
      [organizationId, ids]
    );
    const audit = await db.query(
      `SELECT source,outcome,input,metadata->>'branchId' AS "branchId"
       FROM audit_logs WHERE "organizationId"=$1 AND "actorId"=$2
         AND action='pharmacySales.tender' AND "createdAt">=$3 ORDER BY "createdAt",id`,
      [organizationId, cashierId, since]
    );
    const completion = await db.query(
      `SELECT "saleId","branchId","actorId",payload->>'receiptNumber' AS "receiptNumber"
       FROM pharmacy_sale_events WHERE "organizationId"=$1 AND "saleId"=ANY($2) AND kind='COMPLETED'
       ORDER BY "occurredAt",id`,
      [organizationId, ids]
    );
    return {
      stock: stock.rows,
      sales: sales.rows,
      tenders: tenders.rows,
      drawer: drawer.rows,
      audit: audit.rows,
      completion: completion.rows,
    };
  });
}
