import { expect } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_ROLE_TEMPLATES } from '../../../src/lib/vertical-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const organizationId = PHARMACY_E2E.organizationId;
const otc = PHARMACY_E2E.medicines.otc;
const fixtureKey = 'pharmacy_journey_13';
const secondBranchId = `branch_${fixtureKey}_east`;
const secondLocationId = `stock_location_${fixtureKey}_east`;
const secondLotId = `lot_${fixtureKey}_east`;
const roleId = `role_${fixtureKey}_manager`;

const branches = [
  { id: PHARMACY_E2E.branchId, name: PHARMACY_E2E.branchName },
  { id: secondBranchId, name: 'East Counter E2E' },
] as const;

function localDatabase() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('Journey 13 is local only.');
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
    throw new Error('Journey 13 requires a loopback database.');
  }
  return url.href;
}

export async function journeyDatabase<T>(work: (db: Client) => Promise<T>, readOnly = true) {
  const db = new Client({ connectionString: localDatabase() });
  await db.connect();
  try {
    const { rows } = await db.query<{ restricted: boolean }>(
      'SELECT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows).toEqual([{ restricted: true }]);
    await db.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'true', true)",
      [organizationId]
    );
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } finally {
    await db.end();
  }
}

/** Extend the existing disposable pharmacy seed; never write journey outcomes in the fixture. */
export async function seedJourney13(isMobile: boolean) {
  const branch = branches[isMobile ? 1 : 0];
  const otherBranch = branches[isMobile ? 0 : 1];
  const site = isMobile ? 'east' : 'west';
  const manager = {
    id: `user_${fixtureKey}_${site}`,
    name: `Journey 13 ${isMobile ? 'East' : 'West'} Manager`,
    email: `manager.${site}@journey13.pharmacy-e2e.invalid`,
  };

  const lotId = await journeyDatabase(async (db) => {
    // The two Chromium projects may start in parallel but share one seed.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [fixtureKey]);
    const insertedBranch = await db.query(
      `INSERT INTO pharmacy_branches
         (id,"organizationId",code,name,"addressLine",city,"provinceCode",
          "cashShiftsEnabled","cashShiftVarianceToleranceMinor","updatedAt")
       SELECT $3,"organizationId",'J13-EAST',$4,"addressLine",city,"provinceCode",true,200,now()
       FROM pharmacy_branches WHERE "organizationId"=$1 AND id=$2
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [organizationId, PHARMACY_E2E.branchId, secondBranchId, branches[1].name]
    );
    const shiftBranch = await db.query(
      `UPDATE pharmacy_branches
       SET "cashShiftsEnabled"=true, "cashShiftVarianceToleranceMinor"=200
       WHERE "organizationId"=$1 AND id=$2`,
      [organizationId, PHARMACY_E2E.branchId]
    );
    expect(shiftBranch.rowCount, 'Run the existing pharmacy counter seed first').toBe(1);

    if (insertedBranch.rowCount === 1) {
      await db.query(
        `INSERT INTO pharmacy_stock_locations
           (id,"organizationId","branchId",code,name,kind,"updatedAt")
         SELECT $4,"organizationId",$3,code,name,kind,now()
         FROM pharmacy_stock_locations WHERE "organizationId"=$1 AND id=$2`,
        [organizationId, PHARMACY_E2E.stockLocationId, secondBranchId, secondLocationId]
      );
      await db.query(
        'UPDATE pharmacy_branches SET "defaultStockLocationId"=$3 WHERE "organizationId"=$1 AND id=$2',
        [organizationId, secondBranchId, secondLocationId]
      );
      await db.query(
        `INSERT INTO pharmacy_inventory_lots
           (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack",
            "supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedExpiresAt",
            "receivedExpiryPrecision","receivedAt","updatedAt")
         SELECT $4,"organizationId",$5,"manufacturingBatchId","packLevelId","unitsPerPack",
                "supplierName",'INV-JOURNEY-13-EAST',"unitCostMinor","printedMrpMinor",
                "receivedExpiresAt","receivedExpiryPrecision","receivedAt",now()
         FROM pharmacy_inventory_lots
         WHERE "organizationId"=$1 AND "branchId"=$2 AND "manufacturingBatchId"=$3`,
        [organizationId, PHARMACY_E2E.branchId, otc.batchId, secondLotId, secondBranchId]
      );
      // Let the real ledger trigger derive the east branch balance from the same synthetic
      // receipt and pack-break events as the original seed, never by setting the balance.
      for (const kind of ['RECEIPT', 'BREAK_PACK']) {
        await db.query(
          `INSERT INTO pharmacy_stock_movements
             (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
              "quantityUnits","sealedPackDelta","looseUnitDelta","actorId","idempotencyKey","occurredAt")
           SELECT 'j13_east_' || movement.id,movement."organizationId",$5,$6,$7,
                  movement.kind,movement.disposition,movement."quantityUnits",movement."sealedPackDelta",
                  movement."looseUnitDelta",movement."actorId",'j13_east_' || movement."idempotencyKey",
                  movement."occurredAt"
           FROM pharmacy_stock_movements movement
           JOIN pharmacy_inventory_lots lot ON lot."organizationId"=movement."organizationId"
             AND lot.id=movement."inventoryLotId"
           WHERE movement."organizationId"=$1 AND movement."branchId"=$2
             AND lot."manufacturingBatchId"=$3 AND movement.kind=$4`,
          [
            organizationId,
            PHARMACY_E2E.branchId,
            otc.batchId,
            kind,
            secondBranchId,
            secondLotId,
            secondLocationId,
          ]
        );
      }
    }

    // Both sites have a synthetic licence, using the counter lane's all-day coverage setup.
    await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
      (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules","prescriptionOnlyClasses",
       "prescriptionRetentionDays","controlledRegisterFlags","pharmacistCoverageRule","recordRetentionByClass")
      VALUES ('jurisdiction_journey_13','PHARMACY-JOURNEY-13',1,'2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`);
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
        (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",premises,
         "licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo","licenceEvidenceFileRef",
         "permittedSchedules","qualifiedPersonRegistration","qualifiedPersonValidFrom","qualifiedPersonValidTo",
         "qualifiedPersonCoverageRosterRef","fiscalStatus","retentionPolicy")
       SELECT 'regulatory_j13_' || id,"organizationId",id,1,'2026-09-01',"provinceCode",'jurisdiction_journey_13',
         jsonb_build_object('addressLine',"addressLine",'city',city),'PHARMACY','SYNTHETIC-J13-' || code,
         '2026-09-01','2040-01-01','evidence://journey-13/licence',ARRAY['RX'],'QP-J13-' || code,
         '2026-09-01','2040-01-01','evidence://journey-13/roster','REGISTERED','{}'
       FROM pharmacy_branches WHERE "organizationId"=$1 AND id=$2 ON CONFLICT ("organizationId","branchId",version) DO NOTHING`,
      [organizationId, branch.id]
    );

    // Manager template plus an explicit cashier duty to trade at the counter in this journey.
    // No owner access, all-branch grant, wildcard or product permission change.
    const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'manager')!;
    await db.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"updatedAt")
       VALUES ($1,$2,$3,$4,now()) ON CONFLICT (id) DO NOTHING`,
      [roleId, organizationId, 'journey-13-manager', template.name]
    );
    await db.query(
      `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability)
       SELECT $1 || ':' || capability,$2,$1,capability FROM unnest($3::text[]) AS capability
       ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
      [roleId, organizationId, [...template.capabilities, 'pharmacy:counter']]
    );
    await db.query(
      `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,department,title,"updatedAt")
       SELECT $3,"organizationId",$4,$5,$6,password,department,'Pharmacy Manager',now()
       FROM users WHERE "organizationId"=$1 AND id=$2 ON CONFLICT (id) DO NOTHING`,
      [organizationId, PHARMACY_E2E.sop.managerId, manager.id, roleId, manager.name, manager.email]
    );
    await db.query(
      `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId","updatedAt")
       VALUES ($1,$2,$3,$4,now()) ON CONFLICT ("organizationId","branchId","userId") DO NOTHING`,
      [`assignment_${manager.id}`, organizationId, branch.id, manager.id]
    );

    const lots = await db.query<{ id: string }>(
      `SELECT id FROM pharmacy_inventory_lots
       WHERE "organizationId"=$1 AND "branchId"=$2 AND "manufacturingBatchId"=$3`,
      [organizationId, branch.id, otc.batchId]
    );
    expect(lots.rows).toHaveLength(1);
    return lots.rows[0]!.id;
  }, false);

  return { organizationId, branch, otherBranch, manager, lotId };
}
