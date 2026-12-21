/**
 * T3d follow-up — the audit script reads EVERY branch of the organisation under
 * the restricted runtime role with an empty `app.current_branch_id`, and only
 * the organisation named. Skipped (never silently passed) without a database.
 */
import { randomBytes } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG_A = `org_t3d_audit_a_${suffix}`;
const ORG_B = `org_t3d_audit_b_${suffix}`;
const BRANCH_ONE = `branch_one_${suffix}`;
const BRANCH_TWO = `branch_two_${suffix}`;
const BRANCH_OTHER = `branch_other_${suffix}`;
const EXPIRES_AT = new Date('2027-10-01T00:00:00.000Z');

async function seed(organizationId: string, branchIds: string[], label: string) {
  const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
  const ledger = await import('./stock-ledger');
  await withTenantDb(organizationId, async (db) => {
    const medicine = await db.medicine.create({
      data: {
        organizationId,
        productName: `Audit medicine ${label}`,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId, presentation: 'Tablet, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${label}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    for (const [i, branchId] of branchIds.entries()) {
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId,
          code: `CODE-${label}-${i}`,
          name: `Branch ${label} ${i}`,
          addressLine: '1 Mall Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: { organizationId, branchId, code: `MAIN-${label}-${i}`, name: 'Main', kind: 'STORE' },
      });
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId,
          medicineId: medicine.id,
          batchNumber: `B-${label}-${i}`,
          expiresAt: EXPIRES_AT,
          expiryPrecision: 'DAY',
        },
      });
      await ledger.receiveLot(
        db,
        { organizationId, branchId, actorId: 'user_pharmacist' },
        {
          manufacturingBatchId: batch.id,
          packLevelId: packLevel.id,
          stockLocationId: location.id,
          // 12 against a pack level of 10: a LOT_VS_TODAY finding in every branch.
          unitsPerPack: 12,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${label}-${i}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: EXPIRES_AT,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 24 + i,
          idempotencyKey: `receipt-${label}-${i}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
        }
      );
    }
  });
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await seed(ORG_A, [BRANCH_ONE, BRANCH_TWO], `a-${suffix}`);
  await seed(ORG_B, [BRANCH_OTHER], `b-${suffix}`);
});

describeIfDatabase('pharmacy pack-size audit under the runtime role', () => {
  it('returns lots and stock of every branch of the organisation, and no other', async () => {
    const { runAudit } = await import('../../../scripts/pharmacy-pack-size-audit');
    const report = await runAudit(TEST_DATABASE_URL!, ORG_A, new Date('2026-09-02T09:00:00Z'));

    expect(report.coverage.branches).toEqual([BRANCH_ONE, BRANCH_TWO].sort());
    expect(report.coverage.lots).toBe(2);
    const findings = report.packSizeMismatches.filter((f) => f.reasons.includes('LOT_VS_TODAY'));
    expect(findings.map((f) => f.branchId).sort()).toEqual([BRANCH_ONE, BRANCH_TWO].sort());
    // Stock balances are branch-scoped too: both branches' on-hand units are summed in.
    expect(findings.map((f) => f.onHandUnits).sort()).toEqual([24, 25]);
  });

  it('is read only', async () => {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await expect(client.query(`DELETE FROM "pharmacy_pack_prices" WHERE false`)).rejects.toThrow(
        /read-only/
      );
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
