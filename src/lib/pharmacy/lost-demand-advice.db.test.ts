/**
 * DEV-80 — lost-demand advice tables against PostgreSQL under RLS.
 *
 * Settings and decisions are invisible to another tenant; decisions are
 * append-only except for the sanctioned purge of their own tenant; and the
 * DRAFT-conditional flip that allocates a transfer request lets exactly one of
 * two concurrent allocations through.
 * Skipped unless TEST_DATABASE_URL is set (a NOSUPERUSER NOBYPASSRLS role).
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from '@/lib/db';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const client = url ? db : null;
const describeIfDatabase = url ? describe : describe.skip;

const orgA = `org_ld80_a_${randomUUID()}`;
const orgB = `org_ld80_b_${randomUUID()}`;
const branchA = `br_ld80_a_${randomUUID()}`;
const branchA2 = `br_ld80_a2_${randomUUID()}`;
const reservationBranch = `br_ld80_holds_${randomUUID()}`;
const otherBranch = `br_ld80_other_${randomUUID()}`;
const actorId = `ld80-actor-${randomUUID()}`;

function inOrg<T>(
  organizationId: string,
  work: (db: ScopedDb) => Promise<T>,
  extra: Record<string, string> = {}
) {
  if (!client) throw new Error('TEST_DATABASE_URL required');
  return client.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe(
        "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'false', true)",
        organizationId
      );
      for (const [key, value] of Object.entries(extra))
        await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', key, value);
      return work(tx as ScopedDb);
    },
    { timeout: 30_000 }
  );
}

let decisionId: string;
let transferId: string;

beforeAll(async () => {
  if (!client) return;
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  await assertRlsEnforcingRole(withPlatformDb);
  await client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe("SELECT set_config('app.is_platform_admin', 'true', true)");
    for (const org of [orgA, orgB]) {
      await tx.$executeRawUnsafe(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         VALUES ($1, $1, $1, $1, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
        org
      );
    }
  });
  await inOrg(orgA, async (dbx) => {
    for (const id of [branchA, branchA2, reservationBranch, otherBranch]) {
      await dbx.pharmacyBranch.create({
        data: {
          id,
          organizationId: orgA,
          code: id,
          name: 'Lost demand test',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
    }
    await dbx.pharmacyLostDemandTriggerSetting.create({
      data: { organizationId: orgA, branchId: branchA, updatedByUserId: actorId },
    });
    const decision = await dbx.pharmacyLostDemandAdviceDecision.create({
      data: {
        organizationId: orgA,
        branchId: branchA,
        demandKey: 'sku:medicine_a',
        decision: 'IGNORED',
        actorUserId: actorId,
      },
    });
    decisionId = decision.id;
    const transfer = await dbx.pharmacyInterbranchTransfer.create({
      data: {
        organizationId: orgA,
        fromBranchId: branchA2,
        toBranchId: branchA,
        status: 'DRAFT',
        allocatedById: actorId,
      },
    });
    transferId = transfer.id;
  });
});
afterAll(() => client?.$disconnect());

describeIfDatabase('lost-demand advice tables (DEV-80)', () => {
  it('hides one tenant settings and decisions from another', async () => {
    await inOrg(orgB, async (dbx) => {
      expect(
        await dbx.pharmacyLostDemandTriggerSetting.count({ where: { branchId: branchA } })
      ).toBe(0);
      expect(await dbx.pharmacyLostDemandAdviceDecision.count({ where: { id: decisionId } })).toBe(
        0
      );
    });
    await inOrg(orgA, async (dbx) => {
      expect(
        await dbx.pharmacyLostDemandTriggerSetting.count({ where: { branchId: branchA } })
      ).toBe(1);
    });
  });

  it('refuses a decision written under another tenant', async () => {
    await expect(
      inOrg(orgB, (dbx) =>
        dbx.pharmacyLostDemandAdviceDecision.create({
          data: {
            organizationId: orgA,
            branchId: branchA,
            demandKey: 'sku:medicine_a',
            decision: 'IGNORED',
            actorUserId: actorId,
          },
        })
      )
    ).rejects.toThrow();
  });

  it('keeps decisions append-only', async () => {
    await expect(
      inOrg(orgA, (dbx) =>
        dbx.pharmacyLostDemandAdviceDecision.update({
          where: { id: decisionId },
          data: { reason: 'rewritten' },
        })
      )
    ).rejects.toThrow(/append-only/);
    await expect(
      inOrg(orgA, (dbx) =>
        dbx.pharmacyLostDemandAdviceDecision.delete({ where: { id: decisionId } })
      )
    ).rejects.toThrow(/append-only/);
    // A purge context naming a different tenant authorises nothing here.
    await expect(
      inOrg(
        orgA,
        (dbx) => dbx.pharmacyLostDemandAdviceDecision.delete({ where: { id: decisionId } }),
        { 'app.purging_organization_id': orgB }
      )
    ).rejects.toThrow(/append-only/);
  });

  it('lets exactly one of two concurrent allocations flip a DRAFT request', async () => {
    const flip = (actor: string) =>
      inOrg(orgA, (dbx) =>
        dbx.pharmacyInterbranchTransfer.updateMany({
          where: { id: transferId, organizationId: orgA, status: 'DRAFT' },
          data: { status: 'ALLOCATED', allocatedById: actor },
        })
      );
    const results = await Promise.all([flip('allocator-1'), flip('allocator-2')]);
    expect(results.map((result) => result.count).sort()).toEqual([0, 1]);
    await inOrg(orgA, async (dbx) => {
      const transfer = await dbx.pharmacyInterbranchTransfer.findFirstOrThrow({
        where: { id: transferId },
      });
      expect(transfer.status).toBe('ALLOCATED');
    });
  });

  const purgeDecisions = (extra: Record<string, string>) =>
    inOrg(
      orgA,
      (dbx) =>
        dbx.$executeRawUnsafe(
          'DELETE FROM "pharmacy_lost_demand_advice_decisions" WHERE "organizationId" = $1',
          orgA
        ),
      extra
    );

  it('refuses a tenant transaction that names its own organization as purged', async () => {
    await expect(purgeDecisions({ 'app.purging_organization_id': orgA })).rejects.toThrow(
      /append-only/
    );
  });

  it('lets the platform purge of its own tenant remove decisions', async () => {
    const removed = await purgeDecisions({
      'app.purging_organization_id': orgA,
      'app.is_platform_admin': 'true',
    });
    expect(removed).toBe(1);
  });
});

describeIfDatabase('DEV-991 customer asked for it', () => {
  it('excludes only exact automatic UNKNOWN misses from advice and owner briefings', async () => {
    const { readLostDemandAdvice } = await import('./lost-demand-advice-reader');
    const { readLostSalesRecovery } = await import('./lost-sales-recovery-report');
    const { ownerBriefingWindow, readOwnerBriefingDemand } = await import('./owner-briefing');
    const { readPharmacyOwnerCommandCentre } = await import('./reports');
    const { demandAggregate } = await import('./sales');
    const scope = { organizationId: orgA, branchId: branchA2, actorId };
    const now = new Date('2026-01-15T12:00:00Z');
    const window = ownerBriefingWindow('2026-01-15', 'DAILY');
    const automatic = { source: 'COUNTER_NO_MATCH_AUTOMATIC' };
    const event = {
      organizationId: orgA,
      branchId: branchA2,
      capturedByUserId: actorId,
      requestedText: 'Synthetic procurement request',
      reason: 'NOT_CARRIED' as const,
      saleUnit: 'UNIT' as const,
      quantity: 1,
      createdAt: now,
      inventoryRuleSnapshot: automatic,
    };
    await inOrg(orgA, async (dbx) => {
      await dbx.unfulfilledDemandEvent.createMany({
        data: [
          { ...event, outcome: 'UNKNOWN', quantity: 5, estimatedValueMinor: 9000 },
          { ...event, outcome: 'WILL_RETURN' },
          { ...event, outcome: 'WENT_ELSEWHERE' },
          { ...event, outcome: 'UNKNOWN', inventoryRuleSnapshot: { source: 'CUSTOMER_REQUEST' } },
          {
            ...event,
            outcome: 'UNKNOWN',
            inventoryRuleSnapshot: { ...automatic, reviewed: true },
            createdAt: window.startsAt,
            estimatedValueMinor: 875,
          },
          {
            ...event,
            outcome: 'WILL_RETURN',
            createdAt: window.endsBefore,
            estimatedValueMinor: 990,
          },
        ],
      });
      const { advice } = await readLostDemandAdvice(dbx, scope, now);
      // The five-unit miss cannot replace any of the four one-unit requests undetected.
      expect(advice).toMatchObject([
        {
          label: event.requestedText,
          trigger: { requestCount: 4, lostCanonicalUnits: 4, walkOuts: 4 },
        },
      ]);
      // Include the reviewed request at opening, but not the next day's first request.
      expect(await readOwnerBriefingDemand(dbx, scope, window)).toMatchObject({
        lostDemandMinor: 875,
        walkOuts: 4,
        unvaluedWalkOuts: 3,
        topGap: { displayName: event.requestedText, lostMinor: 875, walkOuts: 4 },
      });
      const filters = { branchIds: [branchA2], from: window.from, to: window.to };
      const dashboard = await readPharmacyOwnerCommandCentre(dbx, filters, now);
      const history = await demandAggregate(dbx, scope, window.startsAt, window.endsBefore);
      expect(history.rows).toMatchObject([
        { _count: { _all: 5 }, _sum: { quantity: 9, estimatedValueMinor: 9875 } },
      ]);
      expect(dashboard.metrics.lostDemandEvents).toBe(4);
      expect(await readLostSalesRecovery(dbx, orgA, filters)).toMatchObject({
        totals: { events: 4, estimatedLostMinor: 875, recoveredMinor: 0, netMinor: 875 },
        missingEstimates: 3,
        byBranch: [{ key: branchA2, events: 4, estimatedLostMinor: 875 }],
      });
    });
  });

  it('records a request once across concurrent retries without creating stock or a sale', async () => {
    const { recordCounterDemand } = await import('./sales');
    const input = {
      requestId: randomUUID(),
      requestedText: 'Synthetic request',
      quantity: 3,
      reason: 'NOT_CARRIED' as const,
    };
    const record = () =>
      inOrg(orgA, (dbx) =>
        recordCounterDemand(dbx, { organizationId: orgA, branchId: branchA, actorId }, input)
      );
    const [a, b] = await Promise.all([record(), record()]);
    expect(a.id).toBe(b.id);
    await inOrg(orgA, async (dbx) => {
      const where = { organizationId: orgA, branchId: branchA };
      expect(await dbx.unfulfilledDemandEvent.findMany({ where })).toMatchObject([
        { id: a.id, quantity: 3, saleId: null, capturedByUserId: actorId },
      ]);
      expect(await dbx.pharmacySale.count({ where })).toBe(0);
      expect(await dbx.pharmacyInventoryLot.count({ where })).toBe(0);
    });
  });

  it.each(['WENT_ELSEWHERE', 'UNKNOWN', 'CUSTOMER_REQUEST'] as const)(
    'records %s once on the same bill without reusing or changing an automatic miss',
    async (choice) => {
      const { captureDemand, recordCounterDemand } = await import('./sales');
      const branch = { organizationId: orgA, branchId: branchA2 };
      const scope = { ...branch, actorId };
      await inOrg(orgA, async (dbx) => {
        const sale = await dbx.pharmacySale.create({
          data: { ...branch, createdByUserId: actorId, status: 'OPEN' },
        });
        const request = {
          saleId: sale.id,
          requestedText: 'Synthetic bill request',
          quantity: 1,
          reason: 'NOT_CARRIED' as const,
        };
        const automatic = await dbx.unfulfilledDemandEvent.create({
          data: {
            ...branch,
            ...request,
            capturedByUserId: actorId,
            saleUnit: 'UNIT',
            outcome: 'UNKNOWN',
            inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_AUTOMATIC' },
            createdAt: new Date(Date.now() - 60_000),
          },
        });
        const record = () =>
          choice === 'CUSTOMER_REQUEST'
            ? recordCounterDemand(dbx, scope, { ...request, requestId: randomUUID() })
            : captureDemand(dbx, scope, {
                ...request,
                shareBillDemand: true,
                saleUnit: 'UNIT',
                outcome: choice,
                inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_CONFIRMED' },
              });
        const { id } = await record();
        expect(id).not.toBe(automatic.id);
        expect((await record()).id).toBe(id);
        const events = await dbx.unfulfilledDemandEvent.findMany({
          where: { saleId: sale.id },
          orderBy: { createdAt: 'asc' },
        });
        expect(events).toHaveLength(2);
        expect(events[0]).toEqual(automatic);
        expect(events[1]).toMatchObject({
          id,
          outcome: choice === 'CUSTOMER_REQUEST' ? 'UNKNOWN' : choice,
          inventoryRuleSnapshot: {
            source: choice === 'CUSTOMER_REQUEST' ? choice : 'COUNTER_NO_MATCH_CONFIRMED',
          },
        });
      });
    }
  );

  it('shares open shortfall captures and records a substitute decline separately on the same bill', async () => {
    const { captureDemand } = await import('./sales');
    const { declineSubstitute } = await import('./substitute-finder');
    const scope = { organizationId: orgA, branchId: branchA2, actorId };
    await inOrg(orgA, async (dbx) => {
      const sale = await dbx.pharmacySale.create({
        data: {
          organizationId: orgA,
          branchId: branchA2,
          createdByUserId: actorId,
          status: 'OPEN',
        },
      });
      const medicine = await dbx.medicine.create({
        data: {
          organizationId: orgA,
          productName: 'Synthetic shortfall',
          productFamily: 'PHARMACEUTICAL',
        },
      });
      const input = {
        saleId: sale.id,
        requestedMedicineId: medicine.id,
        saleUnit: 'UNIT' as const,
        quantity: 2,
        inventoryRuleSnapshot: {},
      };
      const shortfall = await captureDemand(dbx, scope, {
        ...input,
        reason: 'STOCKOUT',
        shareBillDemand: true,
      });
      const declined = await captureDemand(dbx, scope, {
        ...input,
        quantity: 1,
        reason: 'SUBSTITUTE_DECLINED',
      });
      expect(declined.id).not.toBe(shortfall.id);
      await expect(declineSubstitute(dbx, scope, declined.id)).resolves.toMatchObject({
        reason: 'SUBSTITUTE_DECLINED',
        status: 'CLOSED',
      });

      await expect(
        captureDemand(dbx, scope, {
          ...input,
          quantity: 3,
          reason: 'STOCKOUT',
          shareBillDemand: true,
        })
      ).resolves.toMatchObject({ id: shortfall.id, status: 'OPEN', quantity: 2 });

      await dbx.unfulfilledDemandEvent.update({
        where: { id: shortfall.id },
        data: { status: 'CLOSED', closedAt: new Date() },
      });
      const fresh = await captureDemand(dbx, scope, {
        ...input,
        reason: 'STOCKOUT',
        shareBillDemand: true,
      });
      expect(fresh.id).not.toBe(shortfall.id);
      expect(fresh.status).toBe('OPEN');
    });
  });
});

describeIfDatabase('DEV-991 notify and reserve choices', () => {
  it('uses the linked retail customer’s reminder consent and records only a future reserve request', async () => {
    const { recordCounterDemand } = await import('./sales');
    const scope = { organizationId: orgA, branchId: branchA, actorId };
    const { medicine, patient, customer } = await inOrg(orgA, async (tx) => {
      const medicine = await tx.medicine.create({
        data: {
          organizationId: orgA,
          productName: 'Synthetic demand',
          productFamily: 'PHARMACEUTICAL',
        },
      });
      const patient = await tx.pharmacyPatient.create({
        data: { organizationId: orgA, displayName: 'Test reminder contact' },
      });
      const customer = await tx.pharmacyCustomer.create({
        data: { organizationId: orgA, patientId: patient.id, displayName: 'Test customer' },
      });
      return { medicine, patient, customer };
    });
    const input = {
      requestId: randomUUID(),
      requestedText: medicine.productName,
      requestedMedicineId: medicine.id,
      quantity: 2,
      reason: 'STOCKOUT' as const,
      followUp: { customerId: customer.id, channel: 'SMS' as const, reserveOnArrival: true },
    };
    const record = () => inOrg(orgA, (dbx) => recordCounterDemand(dbx, scope, input));
    await expect(record()).rejects.toThrow(/CONSENT_REQUIRED/);
    await inOrg(orgA, async (dbx) => {
      expect(
        await dbx.unfulfilledDemandEvent.count({ where: { requestedMedicineId: medicine.id } })
      ).toBe(0);
      await dbx.patientConsent.create({
        data: {
          organizationId: orgA,
          patientId: patient.id,
          purpose: 'REMINDERS',
          channel: 'SMS',
          version: 1,
          granted: true,
          recordedByUserId: actorId,
        },
      });
    });
    const { id } = await record();
    await inOrg(
      orgA,
      async (dbx) => {
        expect(
          await dbx.pharmacyRestockInterest.findMany({ where: { demandEventId: id } })
        ).toMatchObject([
          {
            patientId: patient.id,
            channel: 'SMS',
            reserveOnArrival: true,
            quantityUnits: 2,
            status: 'OPEN',
          },
        ]);
        expect(await dbx.pharmacySale.count({ where: { branchId: branchA } })).toBe(0);
        expect(await dbx.pharmacyInventoryLot.count({ where: { branchId: branchA } })).toBe(0);
      },
      { 'app.current_branch_id': branchA }
    );
  });
});

describeIfDatabase('purchasing advice for reserved stock', () => {
  const branch = { organizationId: orgA, branchId: reservationBranch };
  const scope = { ...branch, actorId };
  const bound = { 'app.current_user_id': actorId, 'app.current_branch_id': reservationBranch };

  async function placeHolds(tx: ScopedDb) {
    const { seedDepartments } = await import('@/lib/test-support/departments');
    const { receiveLot } = await import('./stock-ledger');
    const { placeCustomerOrder } = await import('./customer-ordering');
    const { createRefillSubscription, openRefillCycle } = await import('./refill-subscriptions');
    await seedDepartments(tx, [orgA], ['PHARMACY']);
    const role = await tx.organizationRole.create({
      data: {
        key: 'order-desk',
        name: 'Order desk',
        permissions: { create: { capability: 'pharmacy:orders', effect: 'ALLOW' } },
      },
    });
    await tx.user.create({
      data: {
        id: actorId,
        organizationRoleId: role.id,
        organizationId: orgA,
        name: 'Order desk',
        email: `${actorId}@example.invalid`,
        department: 'PHARMACY',
        title: 'Clerk',
      },
    });
    const patient = await tx.pharmacyPatient.create({
      data: { organizationId: orgA, displayName: 'Test patient' },
    });
    const customer = await tx.pharmacyCustomer.create({
      data: { organizationId: orgA, patientId: patient.id, displayName: 'Test customer' },
    });
    const location = await tx.pharmacyStockLocation.create({
      data: { ...branch, name: 'Store', code: 'MAIN', kind: 'STORE' },
    });
    const medicine = await tx.medicine.create({
      data: {
        organizationId: orgA,
        productName: 'Synthetic OTC',
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        otc: true,
        presentations: { create: { organizationId: orgA, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const presentationId = medicine.presentations[0]!.id;
    const pack = await tx.packLevel.create({
      data: {
        organizationId: orgA,
        presentationId,
        versionGroupId: randomUUID(),
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2025-01-01'),
      },
    });
    const expiresAt = new Date(medicine.createdAt.getTime() + 365 * 86_400_000);
    const batch = await tx.pharmacyManufacturingBatch.create({
      data: { organizationId: orgA, medicineId: medicine.id, batchNumber: 'B1', expiresAt },
    });
    // One pack per lot forces a separate demand event for each allocation.
    for (const invoice of ['A', 'B', 'C']) {
      await receiveLot(tx, scope, {
        manufacturingBatchId: batch.id,
        stockLocationId: location.id,
        packLevelId: pack.id,
        unitsPerPack: 10,
        quantityUnits: 10,
        supplierName: 'Synthetic supplier',
        supplierInvoiceRef: invoice,
        unitCostMinor: 120,
        printedMrpMinor: 2000,
        receivedAt: new Date(medicine.createdAt.getTime() - 86_400_000),
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        idempotencyKey: randomUUID(),
      });
    }
    const item = { medicineId: medicine.id, presentationId, packLevelId: pack.id };
    const order = await placeCustomerOrder(tx, scope, {
      customerId: customer.id,
      staff: true,
      fulfillment: 'COLLECT',
      intendedPaymentMethod: 'CASH',
      lines: [{ ...item, saleUnit: 'PACK', quantity: 2 }],
    });
    const subscription = await createRefillSubscription(tx, scope, {
      customerId: customer.id,
      ...item,
      packsPerCycle: 1,
      fulfillment: 'COLLECT',
      paymentMode: 'PREPAY',
      firstDueAt: new Date(),
    });
    const cycle = await openRefillCycle(tx, scope, subscription.id);
    // Allocations are written after the order, each with its own event timestamp.
    const { createdAt: now } = await tx.unfulfilledDemandEvent.findFirstOrThrow({
      where: branch,
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return { medicine, order: order!, cycle, now };
  }

  it('keeps order and refill allocations out of requests and the branch rate, even after release', async () => {
    const { readPharmacyBranchComparison } = await import('./branch-comparison');
    const { readLostDemandAdvice } = await import('./lost-demand-advice-reader');
    const { readLostSalesRecovery } = await import('./lost-sales-recovery-report');
    const { readPharmacyOwnerCommandCentre } = await import('./reports');
    const { addRestockInterest, captureDemand, demandAggregate } = await import('./sales');
    const { transitionCustomerOrder } = await import('./customer-ordering');
    const { releaseRefillCycle } = await import('./refill-subscriptions');
    const { UNCONFIRMED_COUNTER_MISS } = await import('./lost-sales');
    const { ownerBriefingWindow, readOwnerBriefingDemand } = await import('./owner-briefing');
    const { medicine, order, cycle, now } = await inOrg(orgA, placeHolds, bound);
    const createdAt = new Date(now.getTime() - 60_000);
    const service = { reason: 'SERVICE_FAILURE' as const, saleUnit: 'PACK' as const, quantity: 1 };
    const advice = async (tx: ScopedDb) => (await readLostDemandAdvice(tx, scope, now)).advice;
    // Include the preceding minute even if allocation finishes just after midnight.
    const window = ownerBriefingWindow(now.toISOString().slice(0, 10), 'WEEKLY');
    const briefing = (tx: ScopedDb) => readOwnerBriefingDemand(tx, scope, window);
    const filters = { branchIds: [reservationBranch], from: window.from, to: window.to };
    const recovery = (tx: ScopedDb) => readLostSalesRecovery(tx, orgA, filters);
    const lostDemandEvents = async (tx: ScopedDb, ingredientId?: string) => {
      const report = await readPharmacyOwnerCommandCentre(tx, { ...filters, ingredientId });
      return report.metrics.lostDemandEvents;
    };
    const comparison = async (tx: ScopedDb) =>
      (
        await readPharmacyBranchComparison(tx, {
          branches: [{ id: reservationBranch, name: 'Order desk' }],
          from: window.from,
          to: window.to,
        })
      ).rows[0];

    await inOrg(orgA, async (tx) => {
      // All three allocations must be visible in all readers' windows.
      expect(now.getTime()).toBeLessThan(window.endsBefore.getTime());
      expect(
        await tx.unfulfilledDemandEvent.count({
          where: {
            ...branch,
            createdAt: { gte: window.startsAt, lte: now },
            NOT: UNCONFIRMED_COUNTER_MISS,
          },
        })
      ).toBe(3);
      expect(await advice(tx)).toEqual([]);
      expect.soft(await briefing(tx), 'reserved stock only').toMatchObject({
        lostDemandMinor: 0,
        walkOuts: 0,
        unvaluedWalkOuts: 0,
        topGap: null,
      });
      expect.soft(await lostDemandEvents(tx), 'reserved stock only').toBe(0);
      expect.soft(await recovery(tx), 'reserved stock only').toMatchObject({
        totals: {
          events: 0,
          estimatedLostMinor: 0,
          recoveredEvents: 0,
          recoveredMinor: 0,
          netMinor: 0,
        },
        missingEstimates: 0,
        byBranch: [],
        bySalt: [],
        byDistributor: [],
      });
      // The read must leave an organization-only caller unable to see branch-only records.
      expect(await tx.pharmacyRestockReservation.count({ where: branch })).toBe(0);
      expect.soft(await comparison(tx), 'reserved stock only').toMatchObject({
        lostDemandRecordedEvents: 0,
        lostDemandEstimateMinor: null,
      });
      const sale = { ...branch, createdByUserId: actorId, status: 'COMPLETED' as const, createdAt };
      await tx.pharmacySale.createMany({ data: Array.from({ length: 9 }, () => sale) });
      const request = { ...service, requestedText: 'Different item', inventoryRuleSnapshot: {} };
      await captureDemand(tx, scope, request, createdAt);
      await captureDemand(tx, { ...scope, branchId: otherBranch }, request, createdAt);
      // One real walk-out in ten visits is exactly the threshold. Any extra visit fires it.
      expect(await advice(tx)).toEqual([]);
    });

    await inOrg(
      orgA,
      async (tx) => {
        expect(await advice(tx)).toEqual([]);
        const allocations = (status: 'RESERVED' | 'RELEASED') =>
          tx.pharmacyRestockReservation.count({ where: { ...branch, status } });
        expect(await allocations('RESERVED')).toBe(3);
        await transitionCustomerOrder(tx, scope, { orderId: order.id, action: 'cancel' });
        await releaseRefillCycle(tx, scope, cycle.id);
        expect(await allocations('RELEASED')).toBe(3);
        expect(
          await tx.unfulfilledDemandEvent.count({ where: { ...branch, status: 'CLOSED' } })
        ).toBe(3);
      },
      bound
    );

    await inOrg(orgA, async (tx) => {
      expect(await advice(tx)).toEqual([]);
      expect.soft(await briefing(tx), 'after release, only this branch’s request').toMatchObject({
        walkOuts: 1,
        unvaluedWalkOuts: 1,
        topGap: { displayName: 'Different item', walkOuts: 1 },
      });
      expect.soft(await comparison(tx), 'one unvalued request in this branch').toMatchObject({
        lostDemandRecordedEvents: 1,
        lostDemandEstimateMinor: null,
      });
      expect.soft(await lostDemandEvents(tx), 'one local request after release').toBe(1);
      expect.soft(await recovery(tx), 'one local request after release').toMatchObject({
        totals: { events: 1, estimatedLostMinor: 0 },
        missingEstimates: 1,
        byBranch: [{ key: reservationBranch, events: 1 }],
      });
    });

    await inOrg(
      orgA,
      async (tx) => {
        const request = {
          ...service,
          requestedMedicineId: medicine.id,
          requestedText: medicine.productName,
        };
        const incomplete = { source: 'MKT_ORDER_RESERVATION', orderId: order.id };
        const orderSnapshot = { ...incomplete, orderLineId: order.lines[0]!.id };
        const legacy = { ...branch, ...request, capturedByUserId: actorId, createdAt };
        await tx.unfulfilledDemandEvent.createMany({
          data: [
            { ...legacy, inventoryRuleSnapshot: {} },
            { ...legacy, inventoryRuleSnapshot: { source: null } },
            { ...legacy, inventoryRuleSnapshot: incomplete },
            { ...legacy, inventoryRuleSnapshot: { ...orderSnapshot, reviewed: true as const } },
            { ...legacy, strength: '20mg', inventoryRuleSnapshot: orderSnapshot },
          ],
        });
        // A cashier can supply the same snapshot as a hold on a genuine visit.
        const visit = await captureDemand(
          tx,
          scope,
          {
            ...request,
            terminalId: 'another-counter',
            inventoryRuleSnapshot: { source: 'REFILL_SUBSCRIPTION_RESERVATION', cycleId: cycle.id },
          },
          createdAt
        );
        await addRestockInterest(tx, scope, {
          demandEventId: visit.id,
          quantityUnits: 10,
          reserveOnArrival: true,
        });
        expect(await advice(tx)).toMatchObject([
          {
            medicineId: medicine.id,
            trigger: { requestCount: 6, walkOuts: 6, latestEventAt: createdAt },
          },
          {
            label: 'Different item',
            trigger: { requestCount: 1, walkOuts: 1, fired: ['WALK_OUT_RATE'] },
          },
        ]);
        expect.soft(await briefing(tx), 'genuine requests with similar snapshots').toMatchObject({
          walkOuts: 7,
          unvaluedWalkOuts: 7,
          topGap: { displayName: medicine.productName, walkOuts: 6 },
        });
        expect.soft(await comparison(tx), 'genuine requests with similar snapshots').toMatchObject({
          lostDemandRecordedEvents: 7,
          lostDemandEstimateMinor: null,
        });
        const history = await demandAggregate(tx, scope, window.startsAt, window.endsBefore);
        expect(history.rows.reduce((sum, row) => sum + row._count._all, 0)).toBe(10);
        expect.soft(await lostDemandEvents(tx), 'requests with similar snapshots').toBe(7);

        // The six medicine requests and the three allocations share an ingredient.
        const ingredient = await tx.ingredient.create({
          data: {
            organizationId: orgA,
            name: 'Order desk ingredient',
            strengths: {
              create: { organizationId: orgA, medicineId: medicine.id, value: '20', unit: 'mg' },
            },
          },
        });
        expect.soft(await lostDemandEvents(tx, ingredient.id), 'requested medicine only').toBe(6);
        expect.soft(await recovery(tx), 'requests with similar snapshots').toMatchObject({
          totals: { events: 7, estimatedLostMinor: 0 },
          missingEstimates: 7,
          byBranch: [{ key: reservationBranch, events: 7 }],
          bySalt: [
            { key: ingredient.name, events: 6 },
            { key: 'Unresolved salt', events: 1 },
          ],
          byDistributor: [{ events: 7 }],
        });
      },
      bound
    );
  });
});

describeIfDatabase('lost-demand advice history limit', () => {
  it('allows 5,000 real requests behind newer holds and misses, then refuses a 5,001st', async () => {
    const { readLostDemandAdvice } = await import('./lost-demand-advice-reader');
    await inOrg(orgA, async (tx) => {
      const { id: branchId } = await tx.pharmacyBranch.create({
        data: {
          organizationId: orgA,
          code: randomUUID(),
          name: 'History limit',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
      const scope = { organizationId: orgA, branchId, actorId };
      const now = new Date('2026-02-01T12:00:00Z');
      const createdAt = new Date(now.getTime() - 60_000);
      // One text group keeps this a single bulk insert without thousands of stock lookups.
      await tx.$executeRaw`
        INSERT INTO pharmacy_unfulfilled_demand_events
          (id, "organizationId", "branchId", "capturedByUserId", "requestedText",
           "saleUnit", quantity, reason, "inventoryRuleSnapshot", "createdAt")
        SELECT ${branchId}::text || '-' || n, ${orgA}, ${branchId}, ${actorId}, 'Text request',
               'UNIT', 1, 'NOT_CARRIED', '{}'::jsonb, ${createdAt}::timestamp
        FROM generate_series(1, 4999) AS n`;

      const medicine = await tx.medicine.create({
        data: { organizationId: orgA, productName: 'Held pack', productFamily: 'PHARMACEUTICAL' },
      });
      const ingredient = await tx.ingredient.create({
        data: { organizationId: orgA, name: 'Synthetic ingredient' },
      });
      await tx.medicineStrengthComponent.create({
        data: {
          organizationId: orgA,
          medicineId: medicine.id,
          ingredientId: ingredient.id,
          value: '0.125',
          unit: 'mg',
        },
      });
      const event = { organizationId: orgA, branchId, capturedByUserId: actorId, quantity: 1 };
      const pack = {
        ...event,
        requestedMedicineId: medicine.id,
        requestedText: medicine.productName,
        saleUnit: 'PACK' as const,
        reason: 'SERVICE_FAILURE' as const,
      };
      const miss = {
        ...event,
        requestedText: 'Text request',
        saleUnit: 'UNIT' as const,
        reason: 'NOT_CARRIED' as const,
        outcome: 'UNKNOWN' as const,
        inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_AUTOMATIC' },
        createdAt: now,
      };
      await tx.unfulfilledDemandEvent.createMany({
        data: [
          { ...pack, createdAt, inventoryRuleSnapshot: { source: null } },
          {
            ...pack,
            quantity: 10,
            createdAt: now,
            inventoryRuleSnapshot: {
              source: 'REFILL_SUBSCRIPTION_RESERVATION',
              cycleId: 'c123456789012345678901234',
            },
          },
          miss,
        ],
      });
      const read = () => readLostDemandAdvice(tx, scope, now);
      expect((await read()).advice).toMatchObject([
        { label: 'Text request', trigger: { requestCount: 4999, latestEventAt: createdAt } },
        {
          medicineId: medicine.id,
          demandKey: `salt:${ingredient.id}:0.125:mg`,
          trigger: { requestCount: 1, latestEventAt: createdAt },
        },
      ]);

      await tx.unfulfilledDemandEvent.create({
        data: { ...miss, inventoryRuleSnapshot: { ...miss.inventoryRuleSnapshot, reviewed: true } },
      });
      await expect(read()).rejects.toThrow('Lost-demand history exceeds the supported window.');
    });
  });
});
