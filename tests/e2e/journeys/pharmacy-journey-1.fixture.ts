import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

export const { organizationId, branchId, cashierId, adminId } = PHARMACY_E2E;
export const secondBranchId = 'branch_pharmacy_journey_1_e2e';
export const thirdMedicine = {
  id: 'medicine_pharmacy_journey_1_e2e',
  name: 'Fathomloz E2E',
  batchId: 'batch_pharmacy_journey_1_e2e',
  batchNumber: 'JRN-1001',
  presentationId: 'presentation_pharmacy_journey_1_e2e',
  packId: 'pack_pharmacy_journey_1_e2e',
  unitsPerPack: 4,
  priceMinor: 1200,
} as const;

const secondLocationId = 'location_pharmacy_journey_1_e2e';
const jurisdictionId = 'jurisdiction_pharmacy_journey_1_e2e';
const starts = new Date('2026-09-01T00:00:00.000Z');
const expires = new Date('2040-01-01T00:00:00.000Z');

export function localJourneyDatabase() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('This journey is local-only.');
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('This journey requires a loopback-only, disposable database.');
  }
  return new Client({ connectionString });
}

async function inTransaction<T>(db: Client, run: (tx: Client) => Promise<T>) {
  await db.query('BEGIN');
  try {
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export function inJourneyTenant<T>(db: Client, run: (tx: Client) => Promise<T>) {
  return inTransaction(db, async (tx) => {
    await tx.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    return run(tx);
  });
}

/** Extend the existing counter seed without changing its roles or rewriting ledger history. */
export async function prepareJourney(db: Client) {
  const {
    rows: [role],
  } = await db.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>('SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
  if (!role?.rolcanlogin || role.rolsuper || role.rolbypassrls) {
    throw new Error('Use the unprivileged pharmacy E2E runtime database role.');
  }

  await inTransaction(db, async (tx) => {
    await tx.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await tx.query(
      `
      INSERT INTO pharmacy_jurisdiction_rule_sets
        (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
         "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
         "pharmacistCoverageRule", "recordRetentionByClass")
      VALUES ($1, 'PHARMACY-JOURNEY-1-E2E', 1, $2,
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}')
      ON CONFLICT (id) DO NOTHING`,
      [jurisdictionId, starts]
    );
  });

  await inJourneyTenant(db, async (tx) => {
    await tx.query(
      `UPDATE pharmacy_branches SET "cashShiftsEnabled" = true
      WHERE "organizationId" = $1 AND id = $2`,
      [organizationId, branchId]
    );
    await tx.query(
      `INSERT INTO pharmacy_branches
      (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
      VALUES ($1, $2, 'JRN-2', 'Second Branch Journey E2E', 'Synthetic E2E Address', 'Lahore', 'PB', NOW())
      ON CONFLICT (id) DO NOTHING`,
      [secondBranchId, organizationId]
    );
    await tx.query(
      `INSERT INTO pharmacy_stock_locations
      (id, "organizationId", "branchId", code, name, kind, "updatedAt")
      VALUES ($1, $2, $3, 'JRN-STORE', 'Second Branch Store E2E', 'STORE', NOW())
      ON CONFLICT (id) DO NOTHING`,
      [secondLocationId, organizationId, secondBranchId]
    );

    for (const id of [branchId, secondBranchId]) {
      await tx.query(
        `INSERT INTO pharmacy_branch_regulatory_profiles
          (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
           "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber", "licenceValidFrom",
           "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules", "qualifiedPersonRegistration",
           "qualifiedPersonValidFrom", "qualifiedPersonValidTo", "qualifiedPersonCoverageRosterRef",
           "fiscalStatus", "retentionPolicy")
        SELECT $1, "organizationId", id, 1, $2, "provinceCode",
           $3, jsonb_build_object('addressLine', "addressLine", 'city', city),
           'PHARMACY', 'SYNTHETIC-JOURNEY-1', $2, $4, 'evidence://journey-1/licence',
           ARRAY['RX'], 'SYNTHETIC-QP-JOURNEY-1', $2, $4, 'evidence://journey-1/roster',
           'REGISTERED', '{}'
        FROM pharmacy_branches WHERE "organizationId" = $5 AND id = $6
        ON CONFLICT ("organizationId", "branchId", version) DO NOTHING`,
        [`regulatory_journey_1_${id}`, starts, jurisdictionId, expires, organizationId, id]
      );
    }

    const item = thirdMedicine;
    await tx.query(
      `INSERT INTO pharmacy_medicines
      (id, "organizationId", "productName", "brandName", manufacturer, "drapRegistrationNumber",
       "drapRegistrationStatus", "productFamily", otc, saleable, "updatedAt")
      VALUES ($1, $2, $3, 'Fathomloz', 'Synthetic Journey Labs', 'DRAP-JRN-E2E-1',
              'REGISTERED', 'PHARMACEUTICAL', true, true, NOW())
      ON CONFLICT (id) DO NOTHING`,
      [item.id, organizationId, item.name]
    );
    await tx.query(
      `INSERT INTO pharmacy_presentations
      (id, "organizationId", "medicineId", "dosageForm", route, presentation, "updatedAt")
      VALUES ($1, $2, $3, 'Lozenge', 'Oral', 'Lozenge', NOW()) ON CONFLICT (id) DO NOTHING`,
      [item.presentationId, organizationId, item.id]
    );
    for (const [id, level, units, parent] of [
      [item.packId, 'BOX', 1, null],
      [`${item.packId}_unit`, 'UNIT', item.unitsPerPack, item.packId],
    ] as const) {
      await tx.query(
        `INSERT INTO pharmacy_pack_levels
        (id, "organizationId", "presentationId", "parentPackLevelId",
         "versionGroupId", version, level, "unitsPerParent", "effectiveFrom")
        VALUES ($1, $2, $3, $4, $1, 1, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
        [id, organizationId, item.presentationId, parent, level, units, starts]
      );
    }
    await tx.query(
      `INSERT INTO pharmacy_manufacturing_batches
      (id, "organizationId", "medicineId", "batchNumber", "expiresAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $5, NOW()) ON CONFLICT (id) DO NOTHING`,
      [item.batchId, organizationId, item.id, item.batchNumber, expires]
    );

    for (const [id, location, packs] of [
      [branchId, PHARMACY_E2E.stockLocationId, 120],
      [secondBranchId, secondLocationId, 7],
    ] as const) {
      // Only post a movement for a newly received lot. The ordinary database trigger projects
      // its stock balance. Never INSERT/UPDATE the balance or re-credit stock on a rerun.
      const lotId = `lot_journey_1_${id}`;
      const lot = await tx.query(
        `INSERT INTO pharmacy_inventory_lots
        (id, "organizationId", "branchId", "manufacturingBatchId", "packLevelId", "unitsPerPack",
         "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
         "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $6, 'Synthetic Journey Distributor', $1, 100, $7, $8, 'DAY', $9, NOW())
        ON CONFLICT (id) DO NOTHING`,
        [
          lotId,
          organizationId,
          id,
          item.batchId,
          item.packId,
          item.unitsPerPack,
          item.priceMinor,
          expires,
          starts,
        ]
      );
      if (lot.rowCount === 1) {
        await tx.query(
          `INSERT INTO pharmacy_stock_movements
          (id, "organizationId", "branchId", "inventoryLotId", "stockLocationId", kind, disposition,
           "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey", "occurredAt")
          VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'AVAILABLE', $6, $7, $8, $1, $9)`,
          [
            `receipt_${lotId}`,
            organizationId,
            id,
            lotId,
            location,
            packs * item.unitsPerPack,
            packs,
            adminId,
            starts,
          ]
        );
      }
    }
  });
}
