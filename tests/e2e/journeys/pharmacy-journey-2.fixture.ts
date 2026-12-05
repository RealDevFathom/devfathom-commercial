import { expect, test as base } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { shelfLabelCode } from '../../../src/lib/pharmacy/shelf-label-code';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, adminId, cashierId, stockLocationId } = PHARMACY_E2E;
const otc = PHARMACY_E2E.medicines.otc;
export const secondBranch = {
  id: 'branch_pharmacy_journey_2',
  name: 'Second Counter E2E',
  locationId: 'stock_location_pharmacy_journey_2',
};
export const expiredBatch = { id: 'batch_pharmacy_journey_2_expired', number: 'FTH-J2-EXPIRED' };
const expiredLot = 'lot_pharmacy_journey_2_expired';
const jurisdiction = 'jurisdiction_pharmacy_journey_2';

async function inTenant<T>(db: Client, run: (tx: Client) => Promise<T>, readOnly = false) {
  await db.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
  try {
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'false', true)",
      [organizationId]
    );
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function prepareStock(db: Client) {
  await db.query(
    `INSERT INTO pharmacy_branches
        (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
      VALUES ($1, $2, 'PCE-J2', $3, '2 Synthetic Test Lane', 'Lahore', 'PB', now())
      ON CONFLICT (id) DO NOTHING`,
    [secondBranch.id, organizationId, secondBranch.name]
  );
  await db.query(
    `INSERT INTO pharmacy_stock_locations (id, "organizationId", "branchId", code, name, kind, "updatedAt")
      VALUES ($1, $2, $3, 'STORE-J2', 'Second branch test store', 'STORE', now())
      ON CONFLICT (id) DO NOTHING`,
    [secondBranch.locationId, organizationId, secondBranch.id]
  );
  await db.query(
    `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
      VALUES ('pba_pharmacy_journey_2', $1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [organizationId, secondBranch.id, cashierId]
  );
  await db.query(
    `INSERT INTO pharmacy_manufacturing_batches
        (id, "organizationId", "medicineId", "batchNumber", "expiresAt", "updatedAt")
      VALUES ($1, $2, $3, $4, '2026-08-31', now()) ON CONFLICT (id) DO NOTHING`,
    [expiredBatch.id, organizationId, otc.id, expiredBatch.number]
  );

  // The ordinary seed has five packs. Add enough stock for repeated runs and put
  // the same in-date batch in both branches. The real ledger trigger, not the
  // test, projects these receipts into available stock balances.
  for (const [id, branch, location, batch, expiry, packs] of [
    ['lot_pharmacy_journey_2_spare', branchId, stockLocationId, otc.batchId, '2028-06-30', 20],
    [
      'lot_pharmacy_journey_2_second',
      secondBranch.id,
      secondBranch.locationId,
      otc.batchId,
      '2028-06-30',
      3,
    ],
    [expiredLot, branchId, stockLocationId, expiredBatch.id, '2026-08-31', 1],
  ] as const) {
    const created = await db.query(
      `INSERT INTO pharmacy_inventory_lots
          (id, "organizationId", "branchId", "manufacturingBatchId", "packLevelId", "unitsPerPack",
           "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
           "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $6, 'Journey 2 synthetic supplier', $1, 125, $7,
                $8, 'DAY', '2026-08-01', now())
        ON CONFLICT (id) DO NOTHING RETURNING id`,
      [
        id,
        organizationId,
        branch,
        batch,
        otc.packLevelIds.box,
        otc.unitsPerPack,
        otc.printedMrpMinor,
        expiry,
      ]
    );
    if (created.rowCount === 1) {
      await db.query(
        `INSERT INTO pharmacy_stock_movements
            (id, "organizationId", "branchId", "inventoryLotId", "stockLocationId", kind,
             disposition, "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey", "occurredAt")
          VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'AVAILABLE', $6, $7, $8, $1, '2026-08-01')`,
        [
          `journey-2-receipt:${id}`,
          organizationId,
          branch,
          id,
          location,
          packs * otc.unitsPerPack,
          packs,
          adminId,
        ]
      );
    }
  }
  const { rows } = await db.query<{ shelfLabelNumber: number }>(
    'SELECT "shelfLabelNumber" FROM pharmacy_inventory_lots WHERE id = $1 AND "organizationId" = $2',
    [expiredLot, organizationId]
  );
  expect(rows).toHaveLength(1);
  return shelfLabelCode(rows[0]!.shelfLabelNumber);
}

async function licenseSellingBranch(db: Client) {
  // Match the existing counter browser fixture. Only the global jurisdiction
  // ruleset requires platform context, and the writable database is disposable.
  await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
  await db.query(
    `INSERT INTO pharmacy_jurisdiction_rule_sets
        (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
         "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
         "pharmacistCoverageRule", "recordRetentionByClass")
      VALUES ($1, 'PHARMACY-JOURNEY-2-E2E', 1, '2026-09-01',
              '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
              '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
              '{"provisional":false,"values":{}}',
              '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
              '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`,
    [jurisdiction]
  );
  await db.query("SELECT set_config('app.is_platform_admin', 'false', true)");
  await db.query(
    `INSERT INTO pharmacy_branch_regulatory_profiles
        (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
         "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber", "licenceValidFrom",
         "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules", "qualifiedPersonRegistration",
         "qualifiedPersonValidFrom", "qualifiedPersonValidTo", "qualifiedPersonCoverageRosterRef",
         "fiscalStatus", "retentionPolicy")
      SELECT 'regulatory_pharmacy_journey_2', "organizationId", id, 1, '2026-09-01', "provinceCode",
             $3, jsonb_build_object('addressLine', "addressLine", 'city', city),
             'PHARMACY', 'JOURNEY-2-E2E-ONLY', '2026-09-01', '2040-01-01',
             'evidence://journey-2/licence', ARRAY['RX'], 'QP-JOURNEY-2-E2E', '2026-09-01',
             '2040-01-01', 'evidence://journey-2/roster', 'REGISTERED', '{}'
      FROM pharmacy_branches WHERE id = $1 AND "organizationId" = $2
      ON CONFLICT DO NOTHING`,
    [branchId, organizationId, jurisdiction]
  );
}

export async function journeySnapshot(db: Client) {
  const { rows } = await db.query<{
    fresh: number;
    expired: number;
    second: number;
    bills: number;
    tenders: number;
  }>(
    `SELECT
       sum(b."onHandUnits") FILTER (WHERE b."branchId" = $2 AND l."manufacturingBatchId" = $3)::int AS fresh,
       sum(b."onHandUnits") FILTER (WHERE b."branchId" = $2 AND l."manufacturingBatchId" = $4)::int AS expired,
       sum(b."onHandUnits") FILTER (WHERE b."branchId" = $5 AND l."manufacturingBatchId" = $3)::int AS second,
       (SELECT count(*)::int FROM pharmacy_sales WHERE "organizationId" = $1 AND "createdByUserId" = $6) AS bills,
       (SELECT count(*)::int FROM pharmacy_tenders WHERE "organizationId" = $1 AND "actorId" = $6) AS tenders
     FROM pharmacy_stock_balances b JOIN pharmacy_inventory_lots l
       ON l."organizationId" = b."organizationId" AND l.id = b."inventoryLotId"
     WHERE b."organizationId" = $1`,
    [organizationId, branchId, otc.batchId, expiredBatch.id, secondBranch.id, cashierId]
  );
  return rows[0]!;
}

type Journey = {
  expiredBarcode: string;
  read<T>(run: (db: Client) => Promise<T>): Promise<T>;
};

export const test = base.extend<{ journey: Journey }>({
  journey: async ({ baseURL }, runTest) => {
    const loopback = (hostname: string) =>
      hostname === '127.0.0.1' || hostname === 'localhost' || hostname.endsWith('.localhost');
    const app = new URL(baseURL ?? '');
    if (
      app.protocol !== 'http:' ||
      !loopback(app.hostname) ||
      process.env.STAGING_DEMO_SEED === '1'
    )
      throw new Error('Journey 2 requires the local pharmacy app and rejects staging seed mode.');
    const connectionString = resolvePharmacyE2eDatabaseUrl();
    if (!['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname))
      throw new Error('Journey 2 requires a loopback database.');

    const db = new Client({ connectionString });
    await db.connect();
    try {
      const { rows } = await db.query<{ safe: boolean }>(
        'SELECT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname = current_user'
      );
      expect(rows).toEqual([{ safe: true }]);
      // Both Chromium projects share these balances. Close this session (and
      // release its lock) even when a browser assertion fails.
      await db.query('SELECT pg_advisory_lock(230817, 2)');
      const expiredBarcode = await inTenant(db, async (tx) => {
        await licenseSellingBranch(tx);
        return prepareStock(tx);
      });
      await runTest({ expiredBarcode, read: (run) => inTenant(db, run, true) });
    } finally {
      await db.end();
    }
  },
});
