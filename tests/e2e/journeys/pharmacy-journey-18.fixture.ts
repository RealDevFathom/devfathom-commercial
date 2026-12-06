import { expect, test as base } from '@playwright/test';
import { hash } from 'bcryptjs';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

export const organization = PHARMACY_E2E.organizationId;
export const source = {
  id: PHARMACY_E2E.branchId,
  name: PHARMACY_E2E.branchName,
  location: 'Front store',
  licence: 'SYNTHETIC-J18-SOURCE',
} as const;
export const destination = {
  id: 'branch_pharmacy_journey_18_e2e',
  name: 'Second Branch E2E',
  location: 'Receiving store E2E',
  locationId: 'location_pharmacy_journey_18_e2e',
  licence: 'SYNTHETIC-J18-DESTINATION',
} as const;

export const clerk = {
  id: 'user_journey_18_clerk',
  email: 'stock.clerk@pharmacy-journey18.devfathom.invalid',
  name: 'Synthetic Stock Clerk',
} as const;
export const colleague = {
  id: 'user_journey_18_colleague',
  email: 'stock.colleague@pharmacy-journey18.devfathom.invalid',
  name: 'Synthetic Stock Colleague',
} as const;

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function localOrigin(baseURL: string | undefined): string {
  const url = new URL(baseURL ?? '');
  if (
    url.protocol !== 'http:' ||
    !(loopback.has(url.hostname) || url.hostname === 'pharmacy-counter-e2e.localhost')
  ) {
    throw new Error('Journey 18 requires a local pharmacy app.');
  }
  return url.origin;
}

async function seed(db: Client, password: string) {
  // Extend the existing synthetic pharmacy with licensed premises and two
  // inventory-only colleagues. Do not seed transfer, movement or journal rows.
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organization]);
    await db.query(
      `INSERT INTO pharmacy_branches
        (id, code, name, "addressLine", city, "provinceCode", "updatedAt")
        VALUES ($1, 'J18-2', $2, '18 Synthetic Road', 'Lahore', 'PB', now())
        ON CONFLICT (id) DO NOTHING`,
      [destination.id, destination.name]
    );
    await db.query(
      `INSERT INTO pharmacy_stock_locations
        (id, "branchId", code, name, kind, "updatedAt")
        VALUES ($1, $2, 'J18-RECEIVE', $3, 'STORE', now())
        ON CONFLICT (id) DO NOTHING`,
      [destination.locationId, destination.id, destination.location]
    );
    // PK-PB v1 is installed by the repository migrations. The profiles are
    // fictional, bound to each branch's own address and individually licensed.
    for (const branch of [source, destination]) {
      await db.query(
        `INSERT INTO pharmacy_branch_regulatory_profiles
          (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
           "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber",
           "licenceValidFrom", "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules",
           "qualifiedPersonRegistration", "qualifiedPersonValidFrom", "qualifiedPersonValidTo",
           "qualifiedPersonCoverageRosterRef", "fiscalStatus", "retentionPolicy")
          SELECT $2, b."organizationId", b.id, 1, '2026-09-01', b."provinceCode", r.id,
            jsonb_build_object('addressLine', b."addressLine", 'city', b.city), 'PHARMACY', $2,
            '2026-09-01', '2040-01-01', 'evidence://journey-18/licence', ARRAY['RX'],
            'SYNTHETIC-J18-QP', '2026-09-01', '2040-01-01', 'evidence://journey-18/roster',
            'REGISTERED', '{}'
          FROM pharmacy_branches b
          CROSS JOIN pharmacy_jurisdiction_rule_sets r
          WHERE b.id = $1 AND b."organizationId" = $3 AND r.code = 'PK-PB' AND r.version = 1
          ON CONFLICT (id) DO NOTHING`,
        [branch.id, branch.licence, organization]
      );
      const profile = await db.query(
        `SELECT "licenceNumber" FROM pharmacy_branch_regulatory_profiles
          WHERE "organizationId" = $1 AND "branchId" = $2 AND NOT "isPlaceholder"`,
        [organization, branch.id]
      );
      expect(profile.rows, 'synthetic licensed premises').toEqual([
        { licenceNumber: branch.licence },
      ]);
    }
    await db.query(
      `UPDATE organizations SET "pharmacyBranchTransfersEnabled" = true WHERE id = $1`,
      [organization]
    );
    await db.query(
      `INSERT INTO organization_departments (id, key, name, "updatedAt")
        VALUES ('department_pharmacy_journey_18_store', 'STORE', 'Store', now())
        ON CONFLICT ("organizationId", key) DO NOTHING`
    );
    const role = 'role_journey_18_stock';
    await db.query(
      `INSERT INTO organization_roles (id, key, name, "updatedAt")
        VALUES ($1, 'journey-18-stock', 'Stock clerk', now()) ON CONFLICT (id) DO NOTHING`,
      [role]
    );
    await db.query(
      `INSERT INTO organization_role_permissions (id, "organizationRoleId", capability)
        VALUES ('perm_journey_18_inventory', $1, 'pharmacy:inventory') ON CONFLICT (id) DO NOTHING`,
      [role]
    );
    const passwordHash = await hash(password, 10);
    for (const actor of [clerk, colleague]) {
      await db.query(
        `INSERT INTO users
          (id, "organizationRoleId", name, email, password, department, title, "updatedAt")
          VALUES ($1, $2, $3, $4, $5, 'STORE', 'Stock clerk', now())
          ON CONFLICT (id) DO UPDATE SET password = EXCLUDED.password, department = EXCLUDED.department`,
        [actor.id, role, actor.name, actor.email, passwordHash]
      );
      for (const branchId of actor === clerk ? [source.id, destination.id] : [source.id]) {
        await db.query(
          `INSERT INTO pharmacy_branch_assignments (id, "branchId", "userId", "updatedAt")
            VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
          [`${actor.id}-${branchId}`, branchId, actor.id]
        );
      }
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export const test = base.extend<{ journey: { db: Client; password: string; origin: string } }>({
  journey: async ({ baseURL }, run) => {
    const origin = localOrigin(baseURL);
    const connectionString = resolvePharmacyE2eDatabaseUrl();
    const database = new URL(connectionString);
    if (process.env.STAGING_DEMO_SEED === '1' || !loopback.has(database.hostname)) {
      throw new Error('Journey 18 requires a local, disposable pharmacy database.');
    }
    if (!/(?:^|[-_])(?:e2e|test)(?:[-_]|$)/i.test(database.pathname.slice(1))) {
      throw new Error('Journey 18 requires a database name containing a test or e2e marker.');
    }
    const db = new Client({ connectionString });
    await db.connect();
    try {
      // The two Chromium projects share this seed. Serialize across workers so
      // one viewport's balances cannot change under the other's assertions.
      await db.query('SELECT pg_advisory_lock(180018)');
      await db.query("SELECT set_config('app.current_organization_id', $1, false)", [organization]);
      const { rows } = await db.query(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD!;
      await seed(db, password);
      await run({ db, password, origin });
    } finally {
      await db.end();
    }
  },
});
