import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, pharmacistId, pharmacistRoleId, patientId, prescriberId } =
  PHARMACY_E2E;
const controlled = PHARMACY_E2E.medicines.controlled;
export const address = '10 Synthetic Journey Lane';
export const witnessName = 'Pharmacy Administrator';
export const otherBranch = {
  id: 'branch_pharmacy_journey_10_secondary',
  name: 'Synthetic Annex E2E',
};

export async function withJourneyDb<T>(run: (db: Client) => Promise<T>): Promise<T> {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('Refusing a staging seed target.');
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Journey 10 requires a loopback database.');
  }
  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    const { rows } = await db.query<{ restricted: boolean }>(
      'SELECT NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_roles WHERE rolname = current_user'
    );
    if (rows[0]?.restricted !== true) throw new Error('Journey 10 requires the RLS runtime role.');
    await db.query("SELECT set_config('app.current_organization_id', $1, false)", [organizationId]);
    return await run(db);
  } finally {
    await db.end();
  }
}

export async function seedJourney(db: Client) {
  const rxId = randomUUID();
  const lineId = randomUUID();
  await db.query('BEGIN');
  try {
    // The existing seed provides the package, identities, PINs and stock. These are
    // the two additional job duties of this journey's pharmacist in its disposable DB.
    await db.query(
      `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability, effect)
       VALUES ('journey10_take_cash', $1, $2, 'pharmacy:counter', 'ALLOW'),
              ('journey10_read_register', $1, $2, 'pharmacy:safety', 'ALLOW')
       ON CONFLICT ("organizationRoleId", capability) DO NOTHING`,
      [organizationId, pharmacistRoleId]
    );
    await db.query(
      `INSERT INTO pharmacy_branches
         (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       SELECT $3, "organizationId", 'PCE-2', $4, '20 Synthetic Journey Lane',
              city, "provinceCode", now()
       FROM pharmacy_branches WHERE "organizationId" = $1 AND id = $2
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, branchId, otherBranch.id, otherBranch.name]
    );
    await db.query(
      `INSERT INTO pharmacy_branch_assignments
         (id, "organizationId", "branchId", "userId", "updatedAt")
       VALUES ('journey10_annex_assignment', $1, $2, $3, now())
       ON CONFLICT ("organizationId", "branchId", "userId") DO NOTHING`,
      [organizationId, otherBranch.id, pharmacistId]
    );
    // Only the global rule-set seed needs platform scope. All assertions use tenant RLS.
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
      (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules","prescriptionOnlyClasses","prescriptionRetentionDays","controlledRegisterFlags","pharmacistCoverageRule","recordRetentionByClass")
      VALUES ('jurisdiction_pharmacy_journey_10','PHARMACY-JOURNEY-10-E2E',1,'2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`);
    await db.query("SELECT set_config('app.is_platform_admin', 'false', true)");
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
      (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",premises,
       "licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo","licenceEvidenceFileRef","permittedSchedules",
       "qualifiedPersonRegistration","qualifiedPersonValidFrom","qualifiedPersonValidTo","qualifiedPersonCoverageRosterRef","fiscalStatus","retentionPolicy")
      SELECT 'journey10_licensed_' || id,"organizationId",id,1,'2026-09-01',"provinceCode",'jurisdiction_pharmacy_journey_10',
        jsonb_build_object('addressLine',"addressLine",'city',city),'PHARMACY','SYNTHETIC-E2E-ONLY','2026-09-01','2040-01-01',
        'evidence://pharmacy-journey-10/licence',ARRAY['RX'],'QP-E2E-ONLY','2026-09-01','2040-01-01',
        'evidence://pharmacy-journey-10/roster','REGISTERED','{}'
      FROM pharmacy_branches WHERE "organizationId" = $1 AND id = ANY($2::text[])
      ON CONFLICT ("organizationId", "branchId", version) DO NOTHING`,
      [organizationId, [branchId, otherBranch.id]]
    );
    await db.query(
      `INSERT INTO pharmacy_prescriptions
        (id,"organizationId","patientId","prescriberId","sourceKind","sourceFileRef","custodyState",
         "validFrom","validUntil","authorizedRepeats","capturedByUserId")
       VALUES ($1,$2,$3,$4,'PAPER_IMAGE','seed://pharmacy-journey-10/prescription.jpg','HELD_AT_PHARMACY',
               current_date-1,current_date+30,1,$5)`,
      [rxId, organizationId, patientId, prescriberId, pharmacistId]
    );
    // One initial fill and one repeat. Each viewport/run gets a fresh prescription.
    await db.query(
      `INSERT INTO pharmacy_prescription_lines
        (id,"organizationId","prescriptionId","lineNumber","medicineId","presentationId",
         "authorizedCanonicalUnits", directions)
       VALUES ($1,$2,$3,1,$4,$5,3,'Synthetic journey fixture')`,
      [lineId, organizationId, rxId, controlled.id, controlled.presentationId]
    );
    await db.query('COMMIT');
    return { rxId, lineId };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function stock(db: Client, branch: string = branchId) {
  return (
    await db.query<{ lotId: string; onHand: number; loose: number }>(
      `SELECT b."inventoryLotId" AS "lotId", b."onHandUnits" AS "onHand", b."looseUnits" AS loose
       FROM pharmacy_stock_balances b
       JOIN pharmacy_inventory_lots l ON l."organizationId" = b."organizationId"
         AND l."branchId" = b."branchId" AND l.id = b."inventoryLotId"
       WHERE b."organizationId" = $1 AND b."branchId" = $2 AND l."manufacturingBatchId" = $3
         AND b.disposition = 'AVAILABLE'`,
      [organizationId, branch, controlled.batchId]
    )
  ).rows;
}

export async function registerSerial(db: Client, branch: string = branchId) {
  const { rows } = await db.query<{ serial: number }>(
    `SELECT COALESCE(max(serial), 0) AS serial FROM pharmacy_controlled_register_entries
     WHERE "organizationId" = $1 AND "branchId" = $2`,
    [organizationId, branch]
  );
  return rows[0]!.serial;
}

export async function registerEntries(db: Client, lineId: string) {
  return (
    await db.query<{ saleId: string }>(
      `SELECT r."branchId", r.serial, r."entryKind", r."quantityCanonicalUnits", r."balanceDelta",
         r."runningBalance", r."inventoryLotId", r."batchNumber", r."patientId", r."patientAddress",
         r."prescriptionId", r."prescriptionLineId", r."recordedByUserId", r."witnessedByUserId",
         r."rxSerialWritten", r.emergency, previous.serial AS "earlierSerial",
         sl."saleId", m.kind AS "movementKind", m."quantityUnits" AS "movementQuantity"
       FROM pharmacy_controlled_register_entries r
       LEFT JOIN pharmacy_stock_movements m ON m."organizationId" = r."organizationId"
         AND m."branchId" = r."branchId" AND m.id = r."stockMovementId"
       LEFT JOIN pharmacy_sale_line_allocations a ON a."organizationId" = m."organizationId"
         AND a."branchId" = m."branchId" AND a."stockMovementId" = m.id
       LEFT JOIN pharmacy_sale_lines sl ON sl."organizationId" = a."organizationId"
         AND sl."branchId" = a."branchId" AND sl.id = a."saleLineId"
       LEFT JOIN pharmacy_controlled_register_entries previous
         ON previous."organizationId" = r."organizationId" AND previous."branchId" = r."branchId"
         AND previous.id = r."refEntryId"
       WHERE r."organizationId" = $1 AND r."prescriptionLineId" = $2 ORDER BY r.serial`,
      [organizationId, lineId]
    )
  ).rows;
}

export async function tenders(db: Client, saleId: string) {
  return (
    await db.query(
      `SELECT s."branchId", s."createdByUserId", s.status, s."receiptNumber", t.type, t."actorId",
         t."amountMinor", t."cashReceivedMinor", t."changeGivenMinor"
       FROM pharmacy_sales s
       JOIN pharmacy_tenders t ON t."organizationId" = s."organizationId"
         AND t."branchId" = s."branchId" AND t."saleId" = s.id
       WHERE s."organizationId" = $1 AND s.id = $2`,
      [organizationId, saleId]
    )
  ).rows;
}

export async function auditRows(db: Client, saleId: string) {
  return (
    await db.query(
      `SELECT "actorId", source, outcome, "targetType", input, metadata->>'branchId' AS "branchId"
       FROM audit_logs WHERE "organizationId" = $1 AND "targetId" = $2
         AND action = 'pharmacySales.addLine' ORDER BY "createdAt", id`,
      [organizationId, saleId]
    )
  ).rows;
}

export async function branchTenders(db: Client, branch: string = branchId) {
  const { rows } = await db.query<{ count: number; totalMinor: number }>(
    `SELECT count(*)::int AS count, COALESCE(sum("amountMinor"), 0)::int AS "totalMinor"
     FROM pharmacy_tenders WHERE "organizationId" = $1 AND "branchId" = $2`,
    [organizationId, branch]
  );
  return rows[0]!;
}
