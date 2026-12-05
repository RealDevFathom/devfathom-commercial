import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const {
  organizationId,
  branchId,
  adminId,
  medicines: { otc },
} = PHARMACY_E2E;
export const otherBranch = {
  id: 'branch_pharmacy_journey8_e2e_annex',
  name: 'Synthetic Journey 8 Annex',
  lotId: 'lot_pharmacy_journey8_e2e_annex',
  locationId: 'store_pharmacy_journey8_e2e_annex',
  onHand: 100,
} as const;

export async function openJourneyDatabase(baseURL: string | undefined) {
  const app = new URL(baseURL ?? '');
  if (app.protocol !== 'http:' || app.hostname !== '127.0.0.1' || !app.port) {
    throw new Error('Journey 8 requires an explicitly configured loopback app.');
  }
  if (process.env.STAGING_DEMO_SEED === '1') {
    throw new Error('Journey 8 cannot use the staging demo seed.');
  }
  const database = new URL(resolvePharmacyE2eDatabaseUrl());
  if (database.hostname !== '127.0.0.1' || database.pathname !== '/pharmacy_journey8_e2e') {
    throw new Error('Journey 8 requires its own loopback pharmacy_journey8_e2e database.');
  }

  const db = new Client({ connectionString: database.href });
  await db.connect();
  try {
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, false), set_config('app.is_platform_admin', 'false', false)",
      [organizationId]
    );
    return db;
  } catch (error) {
    await db.end();
    throw error;
  }
}

/** Extend the existing counter seed, not its files. The annex has stock and is
 * visible to the administrator, but the cashier has no assignment there. */
export async function seedJourneyBranches(db: Client) {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(
      `INSERT INTO pharmacy_branches
       (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       SELECT $3, "organizationId", 'J8-ANNEX', $4, 'Synthetic annex', city, "provinceCode", now()
       FROM pharmacy_branches WHERE "organizationId" = $1 AND id = $2
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, branchId, otherBranch.id, otherBranch.name]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations (id, "organizationId", "branchId", code, name, kind, "updatedAt")
       VALUES ($1, $2, $3, 'J8-STORE', 'Synthetic annex store', 'STORE', now()) ON CONFLICT (id) DO NOTHING`,
      [otherBranch.locationId, organizationId, otherBranch.id]
    );
    await db.query(
      `INSERT INTO pharmacy_inventory_lots
       (id, "organizationId", "branchId", "manufacturingBatchId", "packLevelId", "unitsPerPack",
        "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
        "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", "updatedAt")
       SELECT $4, "organizationId", $5, "manufacturingBatchId", "packLevelId", "unitsPerPack",
        'Synthetic Journey 8', 'J8-ANNEX-STOCK', "unitCostMinor", "printedMrpMinor",
        "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", now()
       FROM pharmacy_inventory_lots
       WHERE "organizationId" = $1 AND "branchId" = $2 AND "manufacturingBatchId" = $3
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, branchId, otc.batchId, otherBranch.lotId, otherBranch.id]
    );
    // Post an opening movement. Do not write the derived on-hand balance.
    await db.query(
      `INSERT INTO pharmacy_stock_movements
       (id, "organizationId", "branchId", "inventoryLotId", "stockLocationId", kind,
        disposition, "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey")
       VALUES ('movement_pharmacy_journey8_e2e_annex', $1, $2, $3, $4, 'OPENING', 'AVAILABLE',
        $5, $6, $7, 'journey8-annex-opening') ON CONFLICT (id) DO NOTHING`,
      [
        organizationId,
        otherBranch.id,
        otherBranch.lotId,
        otherBranch.locationId,
        otherBranch.onHand,
        otherBranch.onHand / otc.unitsPerPack,
        adminId,
      ]
    );
    await db.query(`INSERT INTO pharmacy_jurisdiction_rule_sets
      (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
       "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
       "pharmacistCoverageRule", "recordRetentionByClass")
      VALUES ('jurisdiction_pharmacy_journey8_e2e', 'PHARMACY-JOURNEY8-E2E', 1, '2026-09-01',
        '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
        '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{}}',
        '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
        '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`);
    await db.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
       (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
        "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber",
        "licenceValidFrom", "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules",
        "qualifiedPersonRegistration", "qualifiedPersonValidFrom", "qualifiedPersonValidTo",
        "qualifiedPersonCoverageRosterRef", "fiscalStatus", "retentionPolicy")
       SELECT 'regulatory_journey8_' || id, "organizationId", id, 1, '2026-09-01', "provinceCode",
        'jurisdiction_pharmacy_journey8_e2e', jsonb_build_object('addressLine', "addressLine", 'city', city),
        'PHARMACY', 'SYNTHETIC-JOURNEY8-' || code, '2026-09-01', '2040-01-01',
        'evidence://journey8/licence', ARRAY['RX'], 'QP-JOURNEY8-E2E', '2026-09-01',
        '2040-01-01', 'evidence://journey8/roster', 'REGISTERED', '{}'
       FROM pharmacy_branches WHERE "organizationId" = $1 AND id IN ($2, $3)
       ON CONFLICT ("organizationId", "branchId", version) DO NOTHING`,
      [organizationId, branchId, otherBranch.id]
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function stock(db: Client) {
  return (
    await db.query<{ branchId: string; units: number }>(
      `SELECT b."branchId", sum(b."onHandUnits")::int AS units
     FROM pharmacy_stock_balances b JOIN pharmacy_inventory_lots l
       ON (l."organizationId", l."branchId", l.id) = (b."organizationId", b."branchId", b."inventoryLotId")
     WHERE b."organizationId" = $1 AND b."branchId" IN ($2, $3)
       AND l."manufacturingBatchId" = $4 AND b.disposition = 'AVAILABLE'
     GROUP BY b."branchId" ORDER BY b."branchId"`,
      [organizationId, branchId, otherBranch.id, otc.batchId]
    )
  ).rows;
}

export async function billState(db: Client, saleId: string) {
  const read = async (sql: string) =>
    (await db.query(sql, [organizationId, branchId, saleId])).rows;
  const [sale] = await read(
    `SELECT status, "receiptNumber", "createdByUserId" FROM pharmacy_sales
              WHERE "organizationId" = $1 AND "branchId" = $2 AND id = $3`
  );
  const events = await read(
    `SELECT kind, "actorId", reason, payload FROM pharmacy_sale_events
              WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3
              ORDER BY "occurredAt", id`
  );
  const allocations = await read(
    `SELECT m."quantityUnits", m.id AS "saleMovementId", r."quantityUnits" AS "restoredUnits",
                     r."reversesMovementId", r.reason, r."actorId"
              FROM pharmacy_sale_line_allocations a
              JOIN pharmacy_sale_lines l ON (l."organizationId", l.id) = (a."organizationId", a."saleLineId")
              JOIN pharmacy_stock_movements m ON (m."organizationId", m.id) = (a."organizationId", a."stockMovementId")
              LEFT JOIN pharmacy_stock_movements r ON (r."organizationId", r."reversesMovementId") = (m."organizationId", m.id)
              WHERE l."organizationId" = $1 AND l."branchId" = $2 AND l."saleId" = $3
              ORDER BY a.id`
  );
  const tenders = await read(
    `SELECT id, type, "amountMinor", "drawerSessionId", "actorId" FROM pharmacy_tenders
              WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3
              ORDER BY id`
  );
  const refunds = await read(
    `SELECT "originalTenderId", "amountMinor", "drawerSessionId", "actorId", reason
              FROM pharmacy_refunds WHERE "organizationId" = $1 AND "branchId" = $2 AND "saleId" = $3
              ORDER BY id`
  );
  return { sale, events, allocations, tenders, refunds };
}

export async function drawerCash(db: Client, deviceId: string) {
  return (
    await db.query(
      `SELECT m.kind, m."amountMinor", m."actorId", m.reason
     FROM pharmacy_drawer_movements m JOIN pharmacy_drawer_sessions d
       ON (d."organizationId", d.id) = (m."organizationId", m."drawerSessionId")
     WHERE d."organizationId" = $1 AND d."branchId" = $2 AND d."deviceId" = $3
       AND m.kind IN ('CASH_SALE', 'CASH_REFUND') ORDER BY m."createdAt", m.id`,
      [organizationId, branchId, deviceId]
    )
  ).rows;
}
