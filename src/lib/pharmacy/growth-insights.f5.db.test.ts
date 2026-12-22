// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { writePatientConsent } from './consent-writer';
import type { MarketingScope } from './marketing-service';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const comparisonSale = new Date('2026-05-01T12:00:00Z');
const from = new Date('2026-05-02T06:00:00Z');
const currentSale = new Date('2026-05-02T12:00:00Z');
const cutoff = new Date('2026-05-03T06:00:00Z');
const now = new Date('2026-05-04T12:00:00Z');

async function addMember(db: ScopedDb, scope: MarketingScope, member: number) {
  const { organizationId, branchId, actorId } = scope;
  const displayName = `F5 member ${member}`;
  const { id: patientId } = await db.pharmacyPatient.create({
    data: { organizationId, displayName },
  });
  const { id: customerId } = await db.pharmacyCustomer.create({
    data: { organizationId, patientId, displayName, whatsappOptIn: true },
  });
  await writePatientConsent(
    db,
    organizationId,
    actorId,
    { patientId, purpose: 'LOYALTY', channel: 'IN_PERSON', granted: true },
    comparisonSale
  );
  for (const [period, occurredAt] of [comparisonSale, currentSale].entries()) {
    const sale = await db.pharmacySale.create({
      data: {
        organizationId,
        branchId,
        customerId,
        status: 'COMPLETED',
        completedAt: occurredAt,
        receiptNumber: 2 * member + period + 1,
        createdByUserId: actorId,
      },
    });
    await db.pharmacyLoyaltyPointsEntry.create({
      data: {
        organizationId,
        branchId,
        customerId,
        actorId,
        saleId: sale.id,
        kind: 'EARN',
        points: 1,
        netPaidMinor: 100,
        occurredAt,
        idempotencyKey: sale.id,
      },
    });
  }
  return patientId;
}

it.skipIf(!url)(
  'excludes loyalty members with missing or withdrawn marketing consent from both contact counts',
  async () => {
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { buildPharmacyGrowthInput } = await import('./growth-insights');
    await assertRlsEnforcingRole(withPlatformDb);
    const organizationId = `f5_${randomUUID()}`;
    const rollback = new Error('Roll back F5 fixture');
    await withTenantDb(organizationId, async (db) => {
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'F5 fixture',
          displayName: 'F5 fixture',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        },
      });
      const branch = await db.pharmacyBranch.create({
        data: {
          organizationId,
          code: 'F5',
          name: 'F5 branch',
          addressLine: 'F5 test address',
          city: 'F5 city',
          provinceCode: 'PB',
        },
      });
      const scope = { organizationId, branchId: branch.id, actorId: 'f5-staff', timezone: 'UTC' };
      const members = [];
      for (let i = 0; i < 12; i++) members.push(await addMember(db, scope, i));
      // The twelfth member never grants marketing consent. All twelve have WhatsApp enabled.
      for (const patientId of members.slice(0, 11)) {
        await writePatientConsent(
          db,
          organizationId,
          scope.actorId,
          { patientId, purpose: 'MARKETING', channel: 'WHATSAPP', granted: true },
          comparisonSale
        );
      }
      const checkCounts = async (count: number) => {
        const input = await buildPharmacyGrowthInput(db, scope, from, cutoff, now);
        for (const period of ['CURRENT', 'COMPARISON'] as const) {
          for (const metric of [
            'loyalty_eligible_count',
            'consent_eligible_retail_count',
          ] as const) {
            expect(
              input.facts.find((fact) => fact.period === period && fact.metric === metric)
            ).toMatchObject({ value: String(count), cohortSize: count });
          }
        }
      };
      await checkCounts(11);
      // The eleventh member withdraws after both sales periods. Their earlier grant still exists.
      await writePatientConsent(
        db,
        organizationId,
        scope.actorId,
        { patientId: members[10]!, purpose: 'MARKETING', channel: 'WHATSAPP', granted: false },
        now
      );
      await checkCounts(10);
      throw rollback;
    }).catch((error) => {
      if (error !== rollback) throw error;
    });
  },
  30_000
);
