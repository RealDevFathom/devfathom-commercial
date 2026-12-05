import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, adminId } = PHARMACY_E2E;
export const pharmacist = {
  id: 'user_pharmacy_journey_12',
  email: 'pharmacist.journey12@pharmacy-counter-e2e.devfathom.invalid',
  name: 'Journey 12 Pharmacist',
} as const;
export const medicine = PHARMACY_E2E.medicines.otc;
export const branch = {
  id: 'branch_pharmacy_journey_12',
  name: 'Riverside Pharmacy E2E',
  location: 'store_pharmacy_journey_12',
  lot: 'lot_pharmacy_journey_12',
} as const;
export const gtin = '01234567890128';
const openingUnits = 10_000;

export function requireLocalOrigin(value: string) {
  const url = new URL(value);
  if (
    !['127.0.0.1', 'localhost', 'www.localhost'].includes(url.hostname) ||
    url.protocol !== 'http:' ||
    url.username ||
    url.password
  ) {
    throw new Error('Journey 12 only runs against the isolated local app.');
  }
}

export async function withJourneyDatabase<T>(run: (db: Client) => Promise<T>): Promise<T> {
  if (process.env.STAGING_DEMO_SEED === '1') {
    throw new Error('Journey 12 cannot use the staging-demo seed mode.');
  }
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    throw new Error('Journey 12 only runs against the isolated local pharmacy E2E database.');
  }

  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    const role = await db.query<{ restricted: boolean }>(
      'SELECT NOT (rolsuper OR rolbypassrls) AS restricted FROM pg_roles WHERE rolname = current_user'
    );
    if (role.rows[0]?.restricted !== true)
      throw new Error('Journey 12 requires a restricted role.');
    // Both Chromium projects reuse the same synthetic actor and lot. Keep the stock/money
    // baseline and its assertions isolated even when the projects have separate workers.
    await db.query("SELECT pg_advisory_lock(hashtext('pharmacy-journey-12'))");
    await db.query("SELECT set_config('app.current_organization_id', $1, false)", [organizationId]);
    return await run(db);
  } finally {
    await db.end();
  }
}

export async function seedSecondBranch(db: Client) {
  await db.query('BEGIN');
  try {
    await db.query(
      `INSERT INTO pharmacy_branches
        (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, 'J12-E2E', $3, 'Synthetic Riverside E2E address', 'Lahore', 'PB', now())
       ON CONFLICT (id) DO NOTHING`,
      [branch.id, organizationId, branch.name]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations
        (id, "organizationId", "branchId", code, name, kind, "updatedAt")
       VALUES ($1, $2, $3, 'J12-STORE', 'Riverside shelf', 'STORE', now())
       ON CONFLICT (id) DO NOTHING`,
      [branch.location, organizationId, branch.id]
    );
    await db.query(
      `UPDATE pharmacy_branches SET "defaultStockLocationId" = $1
       WHERE "organizationId" = $2 AND id = $3 AND "defaultStockLocationId" IS NULL`,
      [branch.location, organizationId, branch.id]
    );
    // Reuse the seed's real Pharmacist role and synthetic credential without changing
    // the account shared with the existing counter specs.
    await db.query(
      `INSERT INTO users
        (id, "organizationId", "organizationRoleId", name, email, password, role, department, title, "updatedAt")
       SELECT $1, "organizationId", "organizationRoleId", $2, $3, password, role, department, title, now()
       FROM users WHERE "organizationId" = $4 AND id = $5
       ON CONFLICT (id) DO NOTHING`,
      [pharmacist.id, pharmacist.name, pharmacist.email, organizationId, PHARMACY_E2E.pharmacistId]
    );
    for (const branchId of [PHARMACY_E2E.branchId, branch.id]) {
      await db.query(
        `INSERT INTO pharmacy_branch_assignments
          (id, "organizationId", "branchId", "userId", "updatedAt")
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT ("organizationId", "branchId", "userId") DO NOTHING`,
        [`assignment_j12_${branchId}`, organizationId, branchId, pharmacist.id]
      );
    }
    // This synthetic pharmacist also operates the till. Use the real, existing
    // Take payment grant for this actor only, without changing the Pharmacist role.
    await db.query(
      `INSERT INTO user_permission_overrides
        (id, "organizationId", "userId", capability, effect, reason, "createdById", "updatedAt")
       VALUES ('permission_j12_till_operator', $1, $2, 'pharmacy:counter', 'ALLOW',
         'Synthetic E2E pharmacist also works on till', $3, now())
       ON CONFLICT ("userId", capability) DO NOTHING`,
      [organizationId, pharmacist.id, adminId]
    );
    await db.query(
      `INSERT INTO pharmacy_medicine_barcodes
        (id, "organizationId", "presentationId", "packLevelId", type, code, "normalizedCode")
       VALUES ('barcode_pharmacy_journey_12', $1, $2, $3, 'GTIN', $4, $4)
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, medicine.presentationId, medicine.packLevelIds.box, gtin]
    );
    await db.query(
      `INSERT INTO pharmacy_inventory_lots
        (id, "organizationId", "branchId", "manufacturingBatchId", "packLevelId", "unitsPerPack",
         "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
         "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", "updatedAt")
       SELECT $1, "organizationId", $2, "manufacturingBatchId", "packLevelId", "unitsPerPack",
         'Synthetic Journey 12 Supplier', 'J12-OPENING', "unitCostMinor", "printedMrpMinor",
         "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", now()
       FROM pharmacy_inventory_lots
       WHERE "organizationId" = $3 AND "branchId" = $4 AND "manufacturingBatchId" = $5
       ON CONFLICT (id) DO NOTHING`,
      [branch.lot, branch.id, organizationId, PHARMACY_E2E.branchId, medicine.batchId]
    );
    // Receive stock through the actual ledger trigger, not its balance projection.
    await db.query(
      `INSERT INTO pharmacy_stock_movements
        (id, "organizationId", "branchId", "inventoryLotId", "stockLocationId", kind, disposition,
         "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey", "occurredAt")
       SELECT 'receipt_pharmacy_journey_12', "organizationId", "branchId", id, $2, 'RECEIPT',
         'AVAILABLE', $3, $4, $5, 'pharmacy-journey-12-receipt', "receivedAt"
       FROM pharmacy_inventory_lots WHERE id = $1 AND "organizationId" = $6
       ON CONFLICT (id) DO NOTHING`,
      [
        branch.lot,
        branch.location,
        openingUnits,
        openingUnits / medicine.unitsPerPack,
        adminId,
        organizationId,
      ]
    );
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
      (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
       "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
       "pharmacistCoverageRule", "recordRetentionByClass")
      VALUES ('jurisdiction_pharmacy_journey_12', 'PHARMACY-J12-E2E', 1, '2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}')
      ON CONFLICT (id) DO NOTHING`);
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
        (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
         "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber", "licenceValidFrom",
         "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules",
         "qualifiedPersonRegistration", "qualifiedPersonValidFrom", "qualifiedPersonValidTo",
         "qualifiedPersonCoverageRosterRef", "fiscalStatus", "retentionPolicy")
       SELECT 'regulatory_pharmacy_journey_12', "organizationId", id, 1, '2026-09-01', "provinceCode",
         'jurisdiction_pharmacy_journey_12', jsonb_build_object('addressLine', "addressLine", 'city', city),
         'PHARMACY', 'SYNTHETIC-J12-ONLY', '2026-09-01', '2040-01-01', 'evidence://e2e/j12/licence',
         ARRAY['RX'], 'QP-SYNTHETIC-J12', '2026-09-01', '2040-01-01', 'evidence://e2e/j12/roster',
         'REGISTERED', '{}'
       FROM pharmacy_branches WHERE "organizationId" = $1 AND id = $2
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, branch.id]
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function readStock(db: Client) {
  return (
    await db.query<{ branchId: string; units: number }>(
      `SELECT b."branchId", sum(b."onHandUnits")::int AS units
       FROM pharmacy_stock_balances b
       JOIN pharmacy_inventory_lots l
         ON (l."organizationId", l."branchId", l.id) = (b."organizationId", b."branchId", b."inventoryLotId")
       WHERE b."organizationId" = $1 AND b."branchId" = ANY($2)
         AND l."manufacturingBatchId" = $3 AND b.disposition = 'AVAILABLE'
       GROUP BY b."branchId"`,
      [organizationId, [branch.id, PHARMACY_E2E.branchId], medicine.batchId]
    )
  ).rows;
}
