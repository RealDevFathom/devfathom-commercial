import { expect } from '@playwright/test';
import pg from 'pg';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { pharmacyRegulatoryFixture } from '../../../src/lib/test-support/pharmacy-regulatory';
import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

export const overflowBranch = { id: 'branch_pharmacy_journey_20', name: 'West Counter E2E' };
const { organizationId, roleId, packageId, branchId, medicines } = PHARMACY_E2E;

/** Extend the existing counter seed with the owner, a comparison branch and prerequisites. */
export async function withJourneyDatabase(run: (db: pg.Client) => Promise<void>) {
  if (process.env.STAGING_DEMO_SEED === '1')
    throw new Error('Journey 20 must never use the staging seed.');
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  const target = new URL(connectionString);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))
    throw new Error('Journey 20 requires loopback PostgreSQL.');
  if (!process.env.PHARMACY_E2E_ADMIN_EMAIL?.endsWith('.invalid'))
    throw new Error('Journey 20 requires a synthetic owner email ending in .invalid.');

  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const { rows } = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    // Desktop and mobile share a seeded pharmacy. Hold the lock through the browser flow so
    // neither viewport can add sales between the other's baseline and post-sale assertions.
    await db.query('SELECT pg_advisory_lock(208120)');
    await scoped(db, async () => {
      const owner = await db.query(
        `UPDATE organization_roles r SET key = 'owner', name = 'Owner', "updatedAt" = now()
         FROM users u
         WHERE r."organizationId" = $1 AND r.id = $2 AND r."isSystem"
           AND u."organizationId" = r."organizationId" AND u."organizationRoleId" = r.id
           AND u.id = $3 AND u.role = 'ADMIN' AND u.email = $4 AND r.key IN ('administrator', 'owner')`,
        [organizationId, roleId, PHARMACY_E2E.adminId, process.env.PHARMACY_E2E_ADMIN_EMAIL]
      );
      expect(owner.rowCount, 'run the existing synthetic pharmacy counter seed first').toBe(1);
      // This journey checks that the selling branch requires bank transfer references.
      // New branches allow optional references until an owner enables the policy.
      const required = await db.query(
        `UPDATE pharmacy_branches SET "requirePaymentDetails" = true, "updatedAt" = now()
         WHERE "organizationId" = $1 AND id = $2`,
        [organizationId, branchId]
      );
      expect(required.rowCount).toBe(1);
      await db.query(
        `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city,
                                       "provinceCode", "createdAt", "updatedAt")
         VALUES ($1, $2, 'J20-WEST', $3, '1 Synthetic Test Road', 'Lahore', 'PB', now(), now())
         ON CONFLICT (id) DO NOTHING`,
        [overflowBranch.id, organizationId, overflowBranch.name]
      );
      const branches = await db.query(
        'SELECT id FROM pharmacy_branches WHERE "organizationId" = $1 AND active ORDER BY id',
        [organizationId]
      );
      expect(branches.rows).toEqual([{ id: branchId }, { id: overflowBranch.id }]);
    });
    // The counter seed licenses the counter. Add the real report module to this synthetic package.
    const reports = moduleDefinitionForKey('pharmacy-reports')!;
    const { rules, profile } = pharmacyRegulatoryFixture(branchId);
    await db.query('BEGIN');
    try {
      await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
      await db.query(
        `INSERT INTO platform_modules (id, key, name, category, band, vertical, "routePrefix", "updatedAt")
         VALUES ('module_journey_20_reports', $1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (key) DO NOTHING`,
        [
          reports.key,
          reports.name,
          reports.category,
          reports.band,
          reports.vertical,
          reports.routePrefix,
        ]
      );
      const licensed = await db.query(
        `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
         SELECT 'package_journey_20_reports', $1, id, true FROM platform_modules WHERE key = $2
         ON CONFLICT ("packageId", "moduleId") DO UPDATE SET enabled = true`,
        [packageId, reports.key]
      );
      expect(licensed.rowCount).toBe(1);
      await db.query(
        `INSERT INTO pharmacy_jurisdiction_rule_sets
          (id, code, version, "effectiveFrom", "licenceCategories", "permittedSchedules",
           "prescriptionOnlyClasses", "prescriptionRetentionDays", "controlledRegisterFlags",
           "pharmacistCoverageRule", "recordRetentionByClass")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO NOTHING`,
        [
          rules.id,
          rules.code,
          rules.version,
          rules.effectiveFrom,
          rules.licenceCategories,
          rules.permittedSchedules,
          rules.prescriptionOnlyClasses,
          rules.prescriptionRetentionDays,
          rules.controlledRegisterFlags,
          rules.pharmacistCoverageRule,
          rules.recordRetentionByClass,
        ]
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    await scoped(db, async () => {
      // Satisfy the real regulatory gate with a synthetic, in-date profile bound to this site.
      await db.query(
        `INSERT INTO pharmacy_branch_regulatory_profiles
          (id, "organizationId", "branchId", version, "effectiveFrom", "provinceCode",
           "jurisdictionRuleSetId", premises, "licenceCategory", "licenceNumber",
           "licenceValidFrom", "licenceValidTo", "licenceEvidenceFileRef", "permittedSchedules",
           "qualifiedPersonRegistration", "qualifiedPersonValidFrom", "qualifiedPersonValidTo",
           "qualifiedPersonCoverageRosterRef", "fiscalStatus", "retentionPolicy")
         SELECT 'journey_20_regulatory_profile', "organizationId", id, $3, $4, "provinceCode",
           $5, jsonb_build_object('addressLine', "addressLine", 'city', city), $6, $7,
           $4, $8, $9, $10, $11, $4, $8, $12, $13, $14
         FROM pharmacy_branches WHERE "organizationId" = $1 AND id = $2
         ON CONFLICT ("organizationId", "branchId", version) DO NOTHING`,
        [
          organizationId,
          branchId,
          profile.version,
          profile.effectiveFrom,
          rules.id,
          profile.licenceCategory,
          profile.licenceNumber,
          profile.licenceValidTo,
          profile.licenceEvidenceFileRef,
          profile.permittedSchedules,
          profile.qualifiedPersonRegistration,
          profile.qualifiedPersonCoverageRosterRef,
          profile.fiscalStatus,
          profile.retentionPolicy,
        ]
      );
    });
    await run(db);
  } finally {
    await db.end();
  }
}

async function scoped<T>(db: pg.Client, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export function dailyEvidence(db: pg.Client, day: string, branch: string) {
  return scoped(db, async () => {
    const args = [organizationId, branch, day];
    const totals = await db.query<{ bills: number; sales: number; cash: number; refunds: number }>(
      `WITH bills AS (
         SELECT s.id FROM pharmacy_sales s
         WHERE s."organizationId" = $1 AND s."branchId" = $2
           AND s."businessDate" = $3::date AND s.status = 'COMPLETED'
       )
       SELECT (SELECT count(*) FROM bills)::int AS bills,
         (SELECT coalesce(sum(l."grossMinor" - l."discountMinor"), 0) FROM pharmacy_sale_lines l
           JOIN bills b ON b.id = l."saleId" WHERE l."organizationId" = $1)::int AS sales,
         (SELECT coalesce(sum("amountMinor"), 0) FROM pharmacy_tenders
           WHERE "organizationId" = $1 AND "branchId" = $2 AND "businessDate" = $3::date
             AND type = 'CASH')::int AS cash,
         (SELECT coalesce(sum("amountMinor"), 0) FROM pharmacy_refunds
           WHERE "organizationId" = $1 AND "branchId" = $2 AND "businessDate" = $3::date)::int AS refunds`,
      args
    );
    const stock = await db.query<{ batch: string; units: number }>(
      `SELECT lot."manufacturingBatchId" AS batch, sum(b."onHandUnits")::int AS units
       FROM pharmacy_stock_balances b JOIN pharmacy_inventory_lots lot
         ON (lot."organizationId", lot."branchId", lot.id) = (b."organizationId", b."branchId", b."inventoryLotId")
       WHERE b."organizationId" = $1 AND b."branchId" = $2 AND b.disposition = 'AVAILABLE'
         AND lot."manufacturingBatchId" IN ($3, $4)
       GROUP BY 1 ORDER BY 1`,
      [organizationId, branch, medicines.otc.batchId, medicines.syrup.batchId]
    );
    return { totals: totals.rows[0]!, stock: stock.rows };
  });
}

export function receiptEvidence(db: pg.Client, receipts: number[]) {
  return scoped(db, async () => {
    const args = [organizationId, branchId, receipts];
    const sales = await db.query(
      `SELECT s."receiptNumber" AS receipt, s.status, s."businessDate"::text AS day,
         s."createdByUserId" AS actor, t.type, t."amountMinor" AS amount,
         t."providerRef" AS reference,
         (SELECT jsonb_object_agg(l."medicineId", l."canonicalUnits")
          FROM pharmacy_sale_lines l WHERE l."organizationId" = s."organizationId"
            AND l."branchId" = s."branchId" AND l."saleId" = s.id) AS units
       FROM pharmacy_sales s JOIN pharmacy_tenders t
         ON (t."organizationId", t."branchId", t."saleId") = (s."organizationId", s."branchId", s.id)
       WHERE s."organizationId" = $1 AND s."branchId" = $2 AND s."receiptNumber" = ANY($3::int[])
       ORDER BY array_position($3::int[], s."receiptNumber")`,
      args
    );
    const refunds = await db.query(
      `SELECT s."receiptNumber" AS receipt, t.type, r."amountMinor" AS amount,
         r."businessDate"::text AS day, r."actorId" AS actor, r.reason,
         (SELECT sum(m."amountMinor")::int FROM pharmacy_drawer_movements m
          WHERE m."organizationId" = r."organizationId" AND m."drawerSessionId" = r."drawerSessionId"
            AND m.kind = 'CASH_REFUND') AS drawer_refund
       FROM pharmacy_refunds r JOIN pharmacy_sales s
         ON (s."organizationId", s."branchId", s.id) = (r."organizationId", r."branchId", r."saleId")
       JOIN pharmacy_tenders t ON (t."organizationId", t.id) = (r."organizationId", r."originalTenderId")
       WHERE s."organizationId" = $1 AND s."branchId" = $2 AND s."receiptNumber" = ANY($3::int[])`,
      args
    );
    const returns = await db.query(
      `SELECT l."canonicalUnits" AS units, l."stockLocationId" AS location,
              lot."manufacturingBatchId" AS batch, r."actorId" AS actor
       FROM pharmacy_sale_return_lines l JOIN pharmacy_sale_returns r
         ON (r."organizationId", r."branchId", r.id) = (l."organizationId", l."branchId", l."returnId")
       JOIN pharmacy_sales s
         ON (s."organizationId", s."branchId", s.id) = (r."organizationId", r."branchId", r."originalSaleId")
       JOIN pharmacy_inventory_lots lot
         ON (lot."organizationId", lot."branchId", lot.id) = (l."organizationId", l."branchId", l."inventoryLotId")
       WHERE s."organizationId" = $1 AND s."branchId" = $2 AND s."receiptNumber" = ANY($3::int[])`,
      args
    );
    return { sales: sales.rows, refunds: refunds.rows, returns: returns.rows };
  });
}

export function refundAudit(db: pg.Client, after: Date) {
  return scoped(db, async () => {
    const { rows } = await db.query(
      `SELECT "actorId" AS actor, source, outcome, metadata
       FROM audit_logs WHERE "organizationId" = $1 AND "actorId" = $2
         AND action = 'pharmacySales.returnAndRefund' AND "createdAt" >= $3
       ORDER BY "createdAt", id`,
      [organizationId, PHARMACY_E2E.adminId, after]
    );
    return rows;
  });
}
