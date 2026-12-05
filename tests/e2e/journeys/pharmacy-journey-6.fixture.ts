import { expect } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, adminId, medicines } = PHARMACY_E2E;
export const secondBranchId = 'branch_pharmacy_e2e_journey_6_second';
const secondLocationId = 'location_pharmacy_e2e_journey_6_second';
const secondLotId = 'lot_pharmacy_e2e_journey_6_second';

export function assertLocalJourneyUrl(value: string | undefined, name: string): URL {
  if (!value) throw new Error(`${name} is required for the local pharmacy journey.`);
  const url = new URL(value);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    !url.hostname.endsWith('.localhost')
  ) {
    throw new Error(`${name} must point to the local pharmacy journey sandbox.`);
  }
  return url;
}

/** Run against the existing synthetic counter seed, with the cashier assigned to its first branch. */
export async function withJourneyDatabase(run: (db: Client) => Promise<void>) {
  if (process.env.PHARMACY_E2E !== '1' || process.env.STAGING_DEMO_SEED === '1') {
    throw new Error('The pharmacy journey requires the disposable PHARMACY_E2E seed.');
  }
  const url = assertLocalJourneyUrl(resolvePharmacyE2eDatabaseUrl(), 'PHARMACY_E2E_DATABASE_URL');
  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    const {
      rows: [role],
    } = await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    // The standard Playwright config may schedule both Chromium projects at once.
    // Serialize only this fixture while leaving the app's own RLS and transactions intact.
    await db.query('SELECT pg_advisory_lock(hashtext($1))', ['pharmacy-e2e-journey-6']);
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, false), set_config('app.is_platform_admin', 'true', false)",
      [organizationId]
    );
    await prepareBranches(db);
    await run(db);
  } finally {
    await db.end();
  }
}

async function prepareBranches(db: Client) {
  await db.query('BEGIN');
  try {
    // Same disposable regulatory fixture as the counter suite. Both branches may trade.
    const rules = 'jurisdiction_pharmacy_counter_e2e';
    await db.query(
      `INSERT INTO pharmacy_jurisdiction_rule_sets
        (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules","prescriptionOnlyClasses",
         "prescriptionRetentionDays","controlledRegisterFlags","pharmacistCoverageRule","recordRetentionByClass")
       VALUES ($1,'PHARMACY-COUNTER-E2E',1,'2026-09-01',
         '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
         '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
         '{"provisional":false,"values":{}}',
         '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
         '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`,
      [rules]
    );
    await db.query(
      `INSERT INTO pharmacy_branches
        (id,"organizationId",code,name,"addressLine",city,"provinceCode",active,"updatedAt")
       SELECT $3,"organizationId",'J6-2','Journey Six Second Branch E2E','2 Synthetic Street',
              city,"provinceCode",true,now()
       FROM pharmacy_branches WHERE "organizationId"=$1 AND id=$2 ON CONFLICT (id) DO NOTHING`,
      [organizationId, branchId, secondBranchId]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
       VALUES ($1,$2,$3,'J6-STORE','Journey Six Store E2E','STORE',now()) ON CONFLICT (id) DO NOTHING`,
      [secondLocationId, organizationId, secondBranchId]
    );
    await db.query(
      `UPDATE pharmacy_branches SET "defaultStockLocationId"=$3
       WHERE "organizationId"=$1 AND id=$2 AND "defaultStockLocationId" IS NULL`,
      [organizationId, secondBranchId, secondLocationId]
    );
    for (const [id, regulatoryId] of [
      [branchId, 'regulatory_pharmacy_counter_e2e'],
      [secondBranchId, 'regulatory_pharmacy_e2e_journey_6_second'],
    ]) {
      await db.query(
        `INSERT INTO pharmacy_branch_regulatory_profiles
          (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",premises,
           "licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo","licenceEvidenceFileRef","permittedSchedules",
           "qualifiedPersonRegistration","qualifiedPersonValidFrom","qualifiedPersonValidTo","qualifiedPersonCoverageRosterRef","fiscalStatus","retentionPolicy")
         SELECT $3,"organizationId",id,1,'2026-09-01',"provinceCode",$4,
           jsonb_build_object('addressLine',"addressLine",'city',city),'PHARMACY','SYNTHETIC-E2E-ONLY','2026-09-01','2040-01-01',
           'evidence://pharmacy-counter-e2e/licence',ARRAY['RX'],'QP-E2E-ONLY','2026-09-01','2040-01-01',
           'evidence://pharmacy-counter-e2e/roster','REGISTERED','{}'
         FROM pharmacy_branches WHERE "organizationId"=$1 AND id=$2 ON CONFLICT (id) DO NOTHING`,
        [organizationId, id, regulatoryId, rules]
      );
    }

    // Receive one sealed pack in the other branch through the stock ledger trigger.
    // Never insert or change a stock balance, which is only a projection of movements.
    await db.query(
      `WITH lot AS (
        INSERT INTO pharmacy_inventory_lots
          (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName",
           "supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","receivedExpiresAt",
           "receivedExpiryPrecision","updatedAt")
        SELECT $4,"organizationId",$5,"manufacturingBatchId","packLevelId","unitsPerPack","supplierName",
               'JOURNEY-6-E2E',"unitCostMinor","printedMrpMinor","receivedAt","receivedExpiresAt",
               "receivedExpiryPrecision",now()
        FROM pharmacy_inventory_lots
        WHERE "organizationId"=$1 AND "branchId"=$2 AND "manufacturingBatchId"=$3
        ON CONFLICT (id) DO NOTHING RETURNING *
      )
      INSERT INTO pharmacy_stock_movements
        (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
         "quantityUnits","sealedPackDelta","actorId","idempotencyKey","occurredAt")
      SELECT 'movement_pharmacy_e2e_journey_6_second',"organizationId","branchId",id,$6,'RECEIPT','AVAILABLE',
             "unitsPerPack",1,$7,'receipt-pharmacy-e2e-journey-6-second',"receivedAt" FROM lot`,
      [
        organizationId,
        branchId,
        medicines.otc.batchId,
        secondLotId,
        secondBranchId,
        secondLocationId,
        adminId,
      ]
    );
    const branches = await db.query(
      'SELECT id FROM pharmacy_branches WHERE "organizationId"=$1 AND active ORDER BY id',
      [organizationId]
    );
    expect(branches.rows).toEqual([{ id: branchId }, { id: secondBranchId }]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function readStock(db: Client) {
  return (
    await db.query<{ branchId: string; onHandUnits: number }>(
      `SELECT balance."branchId", balance."onHandUnits"
     FROM pharmacy_stock_balances balance
     JOIN pharmacy_inventory_lots lot ON lot."organizationId"=balance."organizationId"
       AND lot."branchId"=balance."branchId" AND lot.id=balance."inventoryLotId"
     WHERE lot."organizationId"=$1 AND lot."manufacturingBatchId"=$2
       AND balance.disposition='AVAILABLE'
       AND balance."stockLocationId" IN ($3,$4)
     ORDER BY balance."branchId"`,
      [organizationId, medicines.otc.batchId, PHARMACY_E2E.stockLocationId, secondLocationId]
    )
  ).rows;
}
