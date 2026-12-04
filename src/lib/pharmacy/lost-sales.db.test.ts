// @vitest-environment node
/**
 * A counter outcome-chip edit on a lost-sales demand must not rewrite the
 * customer's consent: omitted notify fields keep what was captured, and patient
 * consent rows are never touched. Runs under the restricted RLS role; skipped
 * unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { setDemandOutcome } from './lost-sales';

const url = process.env.TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;
const now = new Date('2026-11-01T12:00:00.000Z');
const phone = '03001234567';

async function fixture() {
  const organizationId = `lost_sales_test_${randomUUID()}`;
  const branchId = `br_lost_sales_${randomUUID()}`;
  const scope = { organizationId, branchId, actorId: 'synthetic-staff' };
  return withTenantDb(organizationId, async (tx) => {
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic lost-sales tests',
        displayName: 'Synthetic lost-sales tests',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    });
    await tx.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        code: branchId,
        name: 'Synthetic branch',
        addressLine: 'Synthetic',
        city: 'Synthetic',
        provinceCode: 'PB',
      },
    });
    const patient = await tx.pharmacyPatient.create({
      data: { organizationId, displayName: 'Synthetic patient', phone: '+923001234567' },
    });
    const consent = await writePatientConsent(
      tx,
      organizationId,
      'synthetic-staff',
      { patientId: patient.id, purpose: 'REMINDERS', channel: 'WHATSAPP', granted: true },
      new Date(+now - 60_000)
    );
    const demand = await tx.unfulfilledDemandEvent.create({
      data: {
        organizationId,
        branchId,
        requestedText: 'Synthetic medicine',
        saleUnit: 'PACK',
        quantity: 1,
        reason: 'STOCKOUT',
        inventoryRuleSnapshot: {},
        capturedByUserId: 'synthetic-staff',
        customerId: patient.id,
        consentRecorded: true,
        visitType: 'WALK_OUT',
        unitPricePkrMinor: 500,
        notifyOptIn: true,
        notifyPhone: phone,
        createdAt: new Date(+now - 60_000),
      },
    });
    return { scope, demandId: demand.id, consentId: consent.id };
  });
}

async function snapshot(organizationId: string, demandId: string) {
  return withTenantDb(organizationId, async (tx) => ({
    demand: await tx.unfulfilledDemandEvent.findFirst({
      where: { id: demandId },
      select: { notifyOptIn: true, notifyPhone: true, consentRecorded: true, customerId: true },
    }),
    consent: await tx.patientConsent.findMany({ orderBy: { version: 'asc' } }),
  }));
}

describeDatabase('lost-sales demand edits leave consent alone under PostgreSQL RLS', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    await assertRlsEnforcingRole(withPlatformDb);
  });

  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it.each([
    { name: 'an outcome-only edit', notify: {} },
    { name: 'a re-sent opt-in without a phone', notify: { notifyOptIn: true } },
  ])('keeps captured notify consent and patient consent on $name', async ({ notify }) => {
    const { scope, demandId } = await fixture();
    const before = await snapshot(scope.organizationId, demandId);
    expect(before.demand).toMatchObject({ notifyOptIn: true, notifyPhone: phone });
    expect(before.consent).toHaveLength(1);

    const result = await withTenantDb(scope.organizationId, (tx) =>
      setDemandOutcome(tx, scope, { demandId, outcome: 'WENT_ELSEWHERE', ...notify }, now)
    );
    expect(result).toMatchObject({
      outcome: 'WENT_ELSEWHERE',
      notifyOptIn: true,
      notifyPhone: phone,
    });
    expect(await snapshot(scope.organizationId, demandId)).toEqual(before);
  });

  it('refuses a phone-only edit without new consent and leaves the captured number', async () => {
    const { scope, demandId } = await fixture();
    const before = await snapshot(scope.organizationId, demandId);
    await expect(
      withTenantDb(scope.organizationId, (tx) =>
        setDemandOutcome(
          tx,
          scope,
          { demandId, outcome: 'WENT_ELSEWHERE', notifyPhone: '03007654321' },
          now
        )
      )
    ).rejects.toThrow('CONSENT_REQUIRED');
    expect(await snapshot(scope.organizationId, demandId)).toEqual(before);
  });

  it('still honours an explicit notify withdrawal without touching patient consent', async () => {
    const { scope, demandId } = await fixture();
    const before = await snapshot(scope.organizationId, demandId);
    await withTenantDb(scope.organizationId, (tx) =>
      setDemandOutcome(tx, scope, { demandId, outcome: 'WENT_ELSEWHERE', notifyOptIn: false }, now)
    );
    const after = await snapshot(scope.organizationId, demandId);
    expect(after.demand).toEqual({ ...before.demand, notifyOptIn: false, notifyPhone: null });
    expect(after.consent).toEqual(before.consent);
  });
});
