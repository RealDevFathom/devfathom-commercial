// @vitest-environment node
/**
 * Visit estimates and counter outcome edits under restricted PostgreSQL RLS.
 * A counter outcome-chip edit on a lost-sales demand must not rewrite the
 * customer's consent: omitted notify fields keep what was captured, and patient
 * consent rows are never touched. Runs under the restricted RLS role; skipped
 * unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
import {
  type ScopedDb,
  withOrganizationDefaults,
  withPlatformDb,
  withTenantDb,
} from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { lostSalesSummary, setDemandOutcome, settleLostSales } from './lost-sales';
import { captureDemand, demandAggregate } from './sales';

const url = process.env.TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;
const now = new Date('2026-11-01T12:00:00.000Z');
const phone = '03001234567';

async function createBranch(tx: ScopedDb, organizationId: string, branchId: string) {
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
}

async function createWorkspace(tx: ScopedDb, organizationId: string, branchId: string) {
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
  await createBranch(tx, organizationId, branchId);
}

async function fixture() {
  const organizationId = `lost_sales_test_${randomUUID()}`;
  const branchId = `br_lost_sales_${randomUUID()}`;
  const scope = { organizationId, branchId, actorId: 'synthetic-staff' };
  return withTenantDb(organizationId, async (tx) => {
    await createWorkspace(tx, organizationId, branchId);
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

function useRestrictedDatabase() {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    await assertRlsEnforcingRole(withPlatformDb);
  });

  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });
}

describeDatabase('lost-sales demand edits leave consent alone under PostgreSQL RLS', () => {
  useRestrictedDatabase();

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

const start = new Date('2026-11-01T23:49:00.000Z');
const boundary = new Date('2026-11-02T00:00:00.000Z');
const end = new Date('2026-11-02T00:22:00.000Z');
const automatic = { source: 'COUNTER_NO_MATCH_AUTOMATIC' };

async function visitFixture(tx: ScopedDb, organizationId: string) {
  const branchId = randomUUID();
  await createWorkspace(tx, organizationId, branchId);
  const scope = { organizationId, branchId, actorId: 'synthetic-staff' };
  const event = {
    organizationId,
    branchId,
    capturedByUserId: scope.actorId,
    requestedText: 'Synthetic request',
    saleUnit: 'UNIT',
    quantity: 1,
    reason: 'NOT_CARRIED',
    inventoryRuleSnapshot: {},
    visitType: 'WALK_OUT',
    createdAt: start,
  } as const;
  const summary = (from = start, to = end) => lostSalesSummary(tx, scope, from, to);

  async function basket(status: 'OPEN' | 'COMPLETED' = 'OPEN') {
    const medicine = await tx.medicine.create({
      data: {
        productName: 'Synthetic ' + randomUUID(),
        productFamily: 'PHARMACEUTICAL',
        otc: true,
        rx: false,
        saleable: true,
        presentations: { create: { presentation: 'Synthetic tablet' } },
      },
      include: { presentations: true },
    });
    const presentationId = medicine.presentations[0]!.id;
    const pack = await tx.packLevel.create({
      data: {
        presentationId,
        versionGroupId: randomUUID(),
        version: 1,
        level: 'STRIP',
        unitsPerParent: 1,
        effectiveFrom: new Date('2026-01-01'),
      },
    });
    const sale = await tx.pharmacySale.create({
      data: {
        organizationId,
        branchId,
        createdByUserId: scope.actorId,
        status,
        createdAt: new Date(+start - 60_000),
        ...(status === 'COMPLETED' && { completedAt: end, receiptNumber: 1 }),
      },
    });
    // Equal gross values are two lines, not duplicate credits for one line.
    for (const discountMinor of [0, 25]) {
      await tx.pharmacySaleLine.create({
        data: {
          organizationId,
          branchId,
          saleId: sale.id,
          medicineId: medicine.id,
          presentationId,
          packLevelId: pack.id,
          saleUnit: 'PACK',
          quantity: 1,
          canonicalUnitsPerSaleUnit: 1,
          canonicalUnits: 1,
          unitPriceMinor: 250,
          grossMinor: 250,
          discountMinor,
          ...(discountMinor > 0 && {
            discountKind: 'DISCOUNT',
            approvedByUserId: scope.actorId,
            approvalPolicy: 'Synthetic discount',
          }),
          proRataCeilingMinor: 250,
          unitCostMinor: 40,
          idempotencyKey: randomUUID(),
        },
      });
    }
    return sale.id;
  }
  return { tx, scope, event, summary, basket };
}

async function withVisits(run: (data: Awaited<ReturnType<typeof visitFixture>>) => Promise<void>) {
  const organizationId = randomUUID();
  const rollback = new Error('Roll back synthetic visits');
  try {
    await withTenantDb(organizationId, async (tx) => {
      await run(await visitFixture(tx, organizationId));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

describeDatabase('DEV-81 visit estimates', () => {
  useRestrictedDatabase();

  it('excludes only exact automatic Unknown misses and leaves raw demand history intact', () =>
    withVisits(async ({ tx, scope, event, summary, basket }) => {
      const saleId = await basket();
      await tx.unfulfilledDemandEvent.createMany({
        data: [
          { ...event, visitId: 'auto', inventoryRuleSnapshot: automatic, saleId },
          { ...event, visitId: 'mixed', inventoryRuleSnapshot: automatic, estLossPkrMinor: 999 },
          {
            ...event,
            visitId: 'mixed',
            visitType: 'PARTIAL',
            inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_CONFIRMED' },
            estLossPkrMinor: 10,
          },
          {
            ...event,
            visitId: 'reviewed',
            inventoryRuleSnapshot: { ...automatic, reviewed: true },
            estLossPkrMinor: 20,
          },
          {
            ...event,
            visitId: 'relabeled',
            inventoryRuleSnapshot: automatic,
            outcome: 'WENT_ELSEWHERE',
            estLossPkrMinor: 30,
          },
        ],
      });
      const before = await demandAggregate(tx, scope, start, end);
      expect(before.rows[0]?._count._all).toBe(5);
      const result = await summary();
      expect(await demandAggregate(tx, scope, start, end)).toEqual(before);
      expect(result).toMatchObject({
        visits: 3,
        walkOuts: 2,
        partialVisits: 1,
        byOutcome: { UNKNOWN: 2, WENT_ELSEWHERE: 1 },
        estLossPkrMinor: 60,
      });
    }));

  it('settles two real visits on one unpaid basket and charges it only on the first date', () =>
    withVisits(async ({ tx, scope, summary, basket }) => {
      const saleId = await basket();
      const request = (requestedText: string, at: Date) =>
        captureDemand(
          tx,
          scope,
          {
            saleId,
            requestedText,
            shareBillDemand: true,
            saleUnit: 'UNIT',
            quantity: 1,
            reason: 'NOT_CARRIED',
            inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_CONFIRMED' },
          },
          at
        );
      const first = await request('First request', start);
      const second = await request('Second request', boundary);
      expect(first.visitId).toBeTruthy();
      expect(second.visitId).not.toBe(first.visitId);
      expect([first.visitType, second.visitType]).toEqual(['PARTIAL', 'PARTIAL']);
      expect(await settleLostSales(tx, scope, end)).toMatchObject({ evaluated: 2, updated: 2 });
      const left = await summary(start, boundary);
      const right = await summary(boundary, end);
      const both = await summary();
      expect([left.visits, right.visits, both.visits]).toEqual([1, 1, 2]);
      expect([left.walkOuts, right.walkOuts, both.walkOuts]).toEqual([1, 1, 2]);
      expect([left.estLossPkrMinor, right.estLossPkrMinor, both.estLossPkrMinor]).toEqual([
        500, 0, 500,
      ]);
    }));

  it('skips earlier ineligible claims and counts tied walk-outs and stored losses once', () =>
    withVisits(async ({ tx, event, summary, basket }) => {
      const saleId = await basket();
      const claim = { ...event, saleId, createdAt: boundary };
      await tx.unfulfilledDemandEvent.createMany({
        data: [
          { ...event, saleId, visitId: 'auto', inventoryRuleSnapshot: automatic },
          { ...event, saleId, visitId: 'partial', visitType: 'PARTIAL', estLossPkrMinor: 5 },
          { ...event, saleId, visitId: null },
          { ...claim, visitId: 'first', estLossPkrMinor: 30 },
          { ...claim, visitId: 'second', estLossPkrMinor: 70 },
          { ...claim, visitId: 'second', estLossPkrMinor: 0 },
          { ...claim, visitId: 'outside', createdAt: end, estLossPkrMinor: 999 },
        ],
      });
      expect.soft(await summary(start, boundary)).toMatchObject({ visits: 1, estLossPkrMinor: 5 });
      expect(await summary(boundary, end)).toMatchObject({
        visits: 2,
        walkOuts: 2,
        byOutcome: { UNKNOWN: 3 },
        estLossPkrMinor: 600,
      });
    }));

  it('ignores completed and partial-only bill links and isolates branch and tenant', () =>
    withVisits(async ({ tx, scope, event, summary, basket }) => {
      const open = await basket();
      const completed = await basket('COMPLETED');
      const otherBranch = randomUUID();
      await createBranch(tx, scope.organizationId, otherBranch);
      const mixed = { ...event, visitId: 'shared' };
      await tx.unfulfilledDemandEvent.createMany({
        data: [
          { ...mixed, saleId: open, visitType: 'PARTIAL', estLossPkrMinor: 12 },
          { ...mixed, saleId: completed, estLossPkrMinor: 23 },
          { ...mixed, branchId: otherBranch, estLossPkrMinor: 999 },
        ],
      });
      const other = randomUUID();
      await withOrganizationDefaults(tx, other, async (scoped) => {
        expect(await lostSalesSummary(scoped, scope, start, end)).toMatchObject({
          visits: 0,
          estLossPkrMinor: 0,
        });
      });
      expect(await summary()).toMatchObject({
        visits: 1,
        walkOuts: 1,
        byOutcome: { UNKNOWN: 2 },
        estLossPkrMinor: 35,
      });
    }));
});
