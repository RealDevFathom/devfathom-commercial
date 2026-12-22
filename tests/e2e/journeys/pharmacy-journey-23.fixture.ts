import { expect, test as base } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

export const secondBranchId = 'branch_pharmacy_journey_23_e2e';
const { organizationId, branchId, cashierId, cashierRoleId, packageId } = PHARMACY_E2E;

const restrictedModules = ['audit', 'pharmacy-crm', 'pharmacy-finance', 'pharmacy-reports'];

async function seedSecondBranchAndModules(db: Client) {
  await db.query('BEGIN');
  try {
    // This is the pre-existing disposable counter package, not a production
    // entitlement override. License these surfaces so permission is what hides them.
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    for (const key of restrictedModules) {
      const module = moduleDefinitionForKey(key);
      if (!module) throw new Error(`Missing module definition for ${key}.`);
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO platform_modules (id, key, name, category, "routePrefix", band, vertical, active, "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, true, now())
         ON CONFLICT (key) DO UPDATE SET active = true
         RETURNING id`,
        [
          `module_pharmacy_journey_23_e2e_${key}`,
          key,
          module.name,
          module.category,
          module.routePrefix,
          module.band,
          module.vertical,
        ]
      );
      await db.query(
        `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
         VALUES ($1, $2, $3, true)
         ON CONFLICT ("packageId", "moduleId") DO UPDATE SET enabled = true`,
        [`package_module_pharmacy_journey_23_e2e_${key}`, packageId, rows[0]!.id]
      );
    }
    // Branch and any journey reads use the tenant scope and the restricted runtime role.
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', $1, true)",
      [organizationId]
    );
    await db.query(
      `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, 'J23-2', 'Journey 23 Second Branch', '2 Synthetic Test Lane', 'Test City', 'PB', now())
       ON CONFLICT (id) DO NOTHING`,
      [secondBranchId, organizationId]
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export const test = base.extend<{ journeyDb: Client }>({
  journeyDb: async ({ baseURL }, use) => {
    if (process.env.PHARMACY_E2E !== '1' || process.env.STAGING_DEMO_SEED === '1') {
      throw new Error('Journey 23 requires the local disposable pharmacy E2E seed.');
    }
    const databaseUrl = new URL(resolvePharmacyE2eDatabaseUrl());
    if (
      !baseURL ||
      !['http:', 'https:'].includes(new URL(baseURL).protocol) ||
      !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname) ||
      !['127.0.0.1', 'localhost'].includes(databaseUrl.hostname)
    ) {
      throw new Error('Journey 23 must use a loopback app and database.');
    }

    const db = new Client({ connectionString: databaseUrl.href });
    await db.connect();
    try {
      expect(
        (await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'))
          .rows
      ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      // Audit entries from the two Chromium projects must not satisfy each
      // other's assertions, even when the projects run on separate workers.
      await db.query("SELECT pg_advisory_lock(hashtext('pharmacy-journey-23'))");
      await seedSecondBranchAndModules(db);
      await db.query(
        "SELECT set_config('app.is_platform_admin', 'false', false), set_config('app.current_organization_id', $1, false)",
        [organizationId]
      );
      expect(
        (
          await db.query(
            'SELECT id FROM pharmacy_branches WHERE "organizationId" = $1 AND active ORDER BY id',
            [organizationId]
          )
        ).rows
      ).toEqual([{ id: branchId }, { id: secondBranchId }]);
      expect(
        (
          await db.query(
            `SELECT u.role, p.capability, p.effect
           FROM users u JOIN organization_role_permissions p
             ON p."organizationRoleId" = u."organizationRoleId"
           WHERE u.id = $1 AND u."organizationId" = $2 AND u."organizationRoleId" = $3
           ORDER BY p.capability`,
            [cashierId, organizationId, cashierRoleId]
          )
        ).rows
      ).toEqual([
        { role: 'EMPLOYEE', capability: 'pharmacy:counter', effect: 'ALLOW' },
        { role: 'EMPLOYEE', capability: 'pharmacy:orders', effect: 'ALLOW' },
      ]);
      expect(
        (
          await db.query(
            `SELECT "branchId" FROM pharmacy_branch_assignments
           WHERE "organizationId" = $1 AND "userId" = $2 AND active`,
            [organizationId, cashierId]
          )
        ).rows
      ).toEqual([{ branchId }]);
      await use(db);
    } finally {
      await db.end();
    }
  },
});

export async function ledgerSnapshot(db: Client) {
  const { rows } = await db.query(
    `SELECT b.id AS "branchId",
       (SELECT coalesce(sum("onHandUnits"), 0)::int FROM pharmacy_stock_balances
        WHERE "organizationId" = b."organizationId" AND "branchId" = b.id) AS "stockUnits",
       (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s."inventoryLotId", s."stockLocationId", s.disposition), '[]')
        FROM pharmacy_stock_balances s
        WHERE s."organizationId" = b."organizationId" AND s."branchId" = b.id) AS "stockBalances",
       (SELECT count(*)::int FROM pharmacy_stock_movements
        WHERE "organizationId" = b."organizationId" AND "branchId" = b.id) AS "stockMovements",
       (SELECT count(*)::int FROM pharmacy_sales
        WHERE "organizationId" = b."organizationId" AND "branchId" = b.id) AS sales,
       (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]') FROM pharmacy_drawer_sessions d
        WHERE d."organizationId" = b."organizationId" AND d."branchId" = b.id) AS drawers,
       (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.id), '[]')
        FROM pharmacy_drawer_movements m JOIN pharmacy_drawer_sessions d
          ON d."organizationId" = m."organizationId" AND d.id = m."drawerSessionId"
        WHERE d."organizationId" = b."organizationId" AND d."branchId" = b.id) AS "cashMovements",
       (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]') FROM pharmacy_tenders t
        WHERE t."organizationId" = b."organizationId" AND t."branchId" = b.id) AS tenders,
       (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]') FROM pharmacy_bookkeeping_transactions t
        WHERE t."organizationId" = b."organizationId" AND t."branchId" = b.id) AS postings,
       (SELECT count(*)::int FROM pharmacy_daily_closes
        WHERE "organizationId" = b."organizationId" AND "branchId" = b.id) AS "dailyCloses"
     FROM pharmacy_branches b
     WHERE b."organizationId" = $1 AND b.id = ANY($2)
     ORDER BY b.id`,
    [organizationId, [branchId, secondBranchId]]
  );
  return rows;
}

export async function fiscalAccessAudit(db: Client, after: string[] = []) {
  return (
    await db.query<{ id: string; outcome: string; errorCode: string; input: string }>(
      `SELECT id, "actorType", "actorRole", source, operation, outcome, "errorCode", input
       FROM audit_logs
       WHERE "organizationId" = $1 AND "actorId" = $2
         AND path = 'pharmacyAccounts.fiscalExceptions'
         AND NOT (id = ANY($3::text[]))
       ORDER BY id`,
      [organizationId, cashierId, after]
    )
  ).rows;
}
