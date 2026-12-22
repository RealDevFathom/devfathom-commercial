import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_ROLE_TEMPLATES } from '../../../src/lib/vertical-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { adminId, organizationId, medicines } = PHARMACY_E2E;

export const secondBranch = {
  id: 'branch_pharmacy_journey_21_other',
  code: 'J21-2',
  name: 'Riverside Journey 21',
  stockLocationId: 'stock_location_pharmacy_journey_21_other',
  onHandUnits: 200,
};

export async function withJourneyDb<T>(run: (db: Client) => Promise<T>) {
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  const database = new URL(connectionString);
  if (
    process.env.PHARMACY_JOURNEY_21 !== '1' ||
    process.env.STAGING_DEMO_SEED === '1' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname)
  ) {
    throw new Error('Journey 21 requires an explicitly opted-in disposable loopback database.');
  }
  if (!/(?:^|[-_])(?:e2e|test)(?:[-_]|$)/i.test(database.pathname.slice(1))) {
    throw new Error('Journey 21 requires a database name containing a test or e2e marker.');
  }
  const db = new Client({ connectionString });
  await db.connect();
  try {
    const {
      rows: [role],
    } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (!role || role.rolsuper || role.rolbypassrls) {
      throw new Error('Journey 21 requires a PostgreSQL runtime role with RLS enforced.');
    }
    await db.query('BEGIN');
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', $1, true)",
      [organizationId]
    );
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } finally {
    await db.end();
  }
}

/** Add only the owner role and the second stocked branch the shared counter seed lacks. */
export async function prepareTwoBranchPharmacy() {
  await withJourneyDb(async (db) => {
    const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner');
    if (!template) throw new Error('The pharmacy Owner template is missing.');
    const { key, name, isSystem, capabilities } = template;
    const {
      rows: [ownerRole],
    } = await db.query<{ id: string }>(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ('role_pharmacy_journey_21_owner', $1, $2, $3, $4, now())
       ON CONFLICT ("organizationId", key) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [organizationId, key, name, isSystem]
    );
    await db.query(
      `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability)
       SELECT $2 || '_' || capability, $1, $2, capability FROM unnest($3::text[]) AS capability
       ON CONFLICT ("organizationRoleId", capability) DO NOTHING`,
      [organizationId, ownerRole!.id, capabilities]
    );
    await db.query(
      'UPDATE users SET "organizationRoleId" = $3 WHERE "organizationId" = $1 AND id = $2',
      [organizationId, adminId, ownerRole!.id]
    );

    await db.query(
      `INSERT INTO pharmacy_branches
       (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($2, $1, $3, $4, 'Synthetic branch address', 'Lahore', 'PB', now())
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, secondBranch.id, secondBranch.code, secondBranch.name]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations
       (id, "organizationId", "branchId", code, name, kind, "updatedAt")
       VALUES ($3, $1, $2, 'J21-STORE', 'Journey 21 Store', 'STORE', now())
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, secondBranch.id, secondBranch.stockLocationId]
    );
    await db.query(
      'UPDATE pharmacy_branches SET "defaultStockLocationId" = $3 WHERE "organizationId" = $1 AND id = $2',
      [organizationId, secondBranch.id, secondBranch.stockLocationId]
    );

    const lotId = 'lot_pharmacy_journey_21_other';
    const { rowCount } = await db.query(
      `INSERT INTO pharmacy_inventory_lots (
         id, "organizationId", "branchId", "manufacturingBatchId", "packLevelId",
         "unitsPerPack", "supplierName", "supplierInvoiceRef", "unitCostMinor",
         "printedMrpMinor", "receivedExpiresAt", "receivedExpiryPrecision", "receivedAt", "updatedAt"
       )
       SELECT $4, "organizationId", $3, "manufacturingBatchId", "packLevelId",
              "unitsPerPack", 'Journey 21 Synthetic Supplier', 'JOURNEY-21-RECEIPT',
              "unitCostMinor", "printedMrpMinor", "receivedExpiresAt", "receivedExpiryPrecision",
              "receivedAt", now()
       FROM pharmacy_inventory_lots
       WHERE "organizationId" = $1 AND "branchId" = $2 AND "manufacturingBatchId" = $5
       ON CONFLICT (id) DO NOTHING`,
      [organizationId, PHARMACY_E2E.branchId, secondBranch.id, lotId, medicines.otc.batchId]
    );
    if (!rowCount) return;
    // Seed opening stock through the real ledger trigger, not the balance projection.
    await db.query(
      `INSERT INTO pharmacy_stock_movements (
         id, "organizationId", "branchId", "inventoryLotId", "stockLocationId", kind, disposition,
         "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey", "occurredAt"
       )
       SELECT $3, "organizationId", "branchId", id, $4, 'RECEIPT', 'AVAILABLE',
              $5::int, $5::int / "unitsPerPack", $6, $3, "receivedAt"
       FROM pharmacy_inventory_lots WHERE "organizationId" = $1 AND id = $2`,
      [
        organizationId,
        lotId,
        'journey-21-opening-stock',
        secondBranch.stockLocationId,
        secondBranch.onHandUnits,
        adminId,
      ]
    );
  });
}

type Stock = {
  manufacturingBatchId: string;
  disposition: string;
  onHandUnits: number;
};

export async function ledgerSnapshot() {
  return withJourneyDb(async (db) => {
    const { rows: branches } = await db.query<{ branchId: string }>(
      'SELECT id AS "branchId" FROM pharmacy_branches WHERE "organizationId" = $1 AND active ORDER BY code',
      [organizationId]
    );
    return Promise.all(
      branches.map(async ({ branchId }) => {
        const args = [organizationId, branchId];
        const { rows: stock } = await db.query<Stock>(
          `SELECT lot."manufacturingBatchId", balance."inventoryLotId", balance."stockLocationId",
                balance.disposition, balance."onHandUnits", balance."sealedPacks", balance."looseUnits"
         FROM pharmacy_stock_balances balance
         JOIN pharmacy_inventory_lots lot ON lot."organizationId" = balance."organizationId"
           AND lot.id = balance."inventoryLotId"
         WHERE balance."organizationId" = $1 AND balance."branchId" = $2
         ORDER BY balance."inventoryLotId", balance."stockLocationId", balance.disposition`,
          args
        );
        const {
          rows: [ledger],
        } = await db.query(
          `SELECT
           (SELECT count(*) FROM pharmacy_stock_movements WHERE "organizationId" = $1 AND "branchId" = $2) AS "stockMovements",
           (SELECT count(*) FROM pharmacy_sales WHERE "organizationId" = $1 AND "branchId" = $2) AS "sales",
           (SELECT jsonb_build_object('count', count(*), 'minor', sum("amountMinor"))
            FROM pharmacy_tenders WHERE "organizationId" = $1 AND "branchId" = $2) AS "tenders",
           (SELECT jsonb_build_object('count', count(*), 'opening', sum("openingFloatMinor"), 'closing', sum("countedCashMinor"))
            FROM pharmacy_drawer_sessions WHERE "organizationId" = $1 AND "branchId" = $2) AS "drawers",
           (SELECT jsonb_build_object('count', count(*), 'minor', sum(m."amountMinor"))
            FROM pharmacy_drawer_movements m JOIN pharmacy_drawer_sessions d
              ON d."organizationId" = m."organizationId" AND d.id = m."drawerSessionId"
            WHERE d."organizationId" = $1 AND d."branchId" = $2) AS "cashMovements"`,
          args
        );
        return { branchId, stock, ledger };
      })
    );
  });
}

export async function invitedMember(email: string) {
  return withJourneyDb(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT u.id, u.status, u.role, u."organizationRoleId", i."acceptedAt", i."invitedById"
       FROM users u JOIN invitations i ON i."organizationId" = u."organizationId" AND i."userId" = u.id
       WHERE u."organizationId" = $1 AND u.email = $2`,
      [organizationId, email]
    );
    return rows;
  });
}
