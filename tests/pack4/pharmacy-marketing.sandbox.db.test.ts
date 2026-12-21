// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { PharmacyCampaignDispatchAttempt } from '@/generated/prisma/client';
import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
import { seedDepartments } from '@/lib/test-support/departments';
import type { TRPCContext } from '@/server/trpc';
import {
  branchMessage,
  draft,
  future,
  router,
  setupDatabase,
  suite,
  template,
} from './pharmacy-marketing.d11.fixtures';

// Use the restricted D11 caller setup without its rollback facade. The append-only
// reservations and events must actually commit in the disposable test database.
async function campaign() {
  const scoped = await import('@/lib/tenancy/scoped-db');
  const organizationId = randomUUID();
  const branchId = randomUUID();
  const userId = randomUUID();
  const db = scoped.createTenantDb(organizationId, userId);
  const now = new Date();
  const quiet = {
    startHour: (now.getUTCHours() + 12) % 24,
    endHour: (now.getUTCHours() + 13) % 24,
  };
  const consent = {
    patientId: randomUUID(),
    purpose: 'MARKETING' as const,
    channel: 'WHATSAPP' as const,
  };
  await scoped.withTenantDb(organizationId, async (tx) => {
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic',
        displayName: 'Synthetic',
        vertical: 'PHARMACY',
        timezone: 'UTC',
      },
    });
    await seedDepartments(tx, [organizationId], ['PHARMACY']);
    await tx.user.create({
      data: {
        id: userId,
        organizationId,
        name: 'Synthetic',
        email: userId + '@example.test',
        role: 'ADMIN',
        status: 'ACTIVE',
        department: 'PHARMACY',
        title: 'Administrator',
      },
    });
    await tx.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        code: branchId,
        name: 'Synthetic',
        addressLine: 'Test',
        city: 'Test',
        provinceCode: 'PB',
      },
    });
    await tx.pharmacyBranchAssignment.create({ data: { organizationId, userId, branchId } });
    await tx.pharmacyMarketingSendPolicy.create({
      data: {
        organizationId,
        weeklyMax: 2,
        monthlyMax: 2,
        quietStartHour: quiet.startHour,
        quietEndHour: quiet.endHour,
      },
    });
    await tx.pharmacyPatient.create({
      data: { id: consent.patientId, organizationId, displayName: 'Synthetic' },
    });
    const customer = await tx.pharmacyCustomer.create({
      data: {
        organizationId,
        patientId: consent.patientId,
        displayName: 'Synthetic',
        whatsappOptIn: true,
      },
    });
    await writePatientConsent(tx, organizationId, userId, { ...consent, granted: true });
    await tx.pharmacySale.create({
      data: {
        organizationId,
        branchId,
        customerId: customer.id,
        status: 'COMPLETED',
        createdByUserId: userId,
        completedAt: now,
        businessDate: now,
      },
    });
  });
  const api = router.createCaller({
    db,
    entitlements: { organizationId, enabledModules: ['pharmacy-crm'], modules: [] },
    organization: { id: organizationId },
    session: {
      expires: future().toISOString(),
      user: { id: userId, organizationId, role: 'ADMIN', status: 'ACTIVE' },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
  const reviewed = await api.approveTemplate({ ...template, branchId });
  const create = () =>
    api.createDraft({
      ...draft(reviewed.id),
      branchId,
      quietHours: quiet,
      frequencyCap: { max: 3, windowDays: 7 },
    });
  const { id: campaignId } = await create();
  const input = { branchId, campaignId };
  await api.approve(input);
  const withdraw = () =>
    scoped.withTenantDb(organizationId, (tx) =>
      writePatientConsent(tx, organizationId, userId, { ...consent, granted: false })
    );
  const dispatch = (requestKey = 'first', retry = false) =>
    api.sandbox({ ...input, requestKey, retry });
  const events = () => db.pharmacyCampaignDeliveryEvent.findMany({ where: { organizationId } });
  return { api, input, dispatch, withdraw, events, db, organizationId, userId, create };
}

// Interpose only after the reservation is durable. Reading sandboxOutcome is
// the point where the dispatcher supplies the pure adapter's second argument.
async function afterReservation(change: () => Promise<unknown>) {
  const scoped = await import('@/lib/tenancy/scoped-db');
  const original = scoped.withTenantDb;
  const adapterInput = vi.fn();
  vi.spyOn(scoped, 'withTenantDb').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (
      result &&
      typeof result === 'object' &&
      'execute' in result &&
      result.execute &&
      'attempt' in result
    ) {
      const attempt = result.attempt as PharmacyCampaignDispatchAttempt;
      const outcome = attempt.sandboxOutcome;
      Object.defineProperty(attempt, 'sandboxOutcome', {
        get: () => {
          adapterInput();
          return outcome;
        },
      });
      await change();
    }
    return result;
  });
  return adapterInput;
}

suite('sandbox delivery after a committed marketing reservation', () => {
  setupDatabase();
  afterEach(() => vi.restoreAllMocks());

  it('distinguishes the committed retry from concurrent requests in the audit log', async () => {
    const { api, input, dispatch, db, organizationId, userId } = await campaign();
    await api.capture(input);
    // The shared D11 fixture normally stubs request audits. Persist them too so
    // two successful requests cannot be mistaken for two delivered attempts.
    const audit = await import('@/server/audit');
    const actual = await vi.importActual<typeof audit>('@/server/audit');
    const recorder = vi.mocked(audit.recordTrpcAudit);
    recorder.mockImplementation(actual.recordTrpcAudit);
    try {
      await api.sandbox({ ...input, requestKey: 'first', outcome: 'REJECTED' });
      await Promise.all([dispatch('retry-key', true), dispatch('retry-key', true)]);
      await actual.flushAuditWritesForTest();
    } finally {
      recorder.mockReset();
    }

    const requests = await db.auditLog.findMany({
      where: { organizationId, action: 'pharmacy_marketing' },
    });
    expect(requests).toHaveLength(3);
    for (const row of requests)
      expect(row).toMatchObject({ actorId: userId, outcome: 'SUCCESS', input: '[skipped]' });

    const attempts = await db.pharmacyCampaignDispatchAttempt.findMany({
      where: { organizationId },
      orderBy: { attemptNumber: 'asc' },
      include: { events: true },
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[1].events.map((e) => e.state).sort()).toEqual([
      'DELIVERED',
      'PROVIDER_ACCEPTED',
    ]);
    const records = await db.auditLog.findMany({
      where: { organizationId, targetType: 'PharmacyCampaignDispatchAttempt' },
      select: {
        actorId: true,
        action: true,
        targetId: true,
        metadata: true,
        result: true,
        input: true,
      },
    });
    expect(records).toHaveLength(2);
    for (const attempt of attempts) {
      expect(records).toContainEqual({
        actorId: userId,
        action: 'pharmacyMarketing.recordSandboxResult',
        targetId: attempt.id,
        metadata: { ...input, attemptNumber: attempt.attemptNumber },
        result: { state: attempt.attemptNumber === 1 ? 'FAILED' : 'DELIVERED' },
        input: null,
      });
    }
    expect(await db.pharmacyMessageLog.count()).toBe(0);
  });

  it('audits suppression at reservation once without copying consent details', async () => {
    const { api, input, dispatch, db, withdraw } = await campaign();
    await api.capture(input);
    await withdraw();
    const history = await dispatch();
    await dispatch();
    expect(history.suppressed).toBe(1);
    expect(
      await db.auditLog.findMany({
        where: { targetId: history.attempts[0].id },
        select: { result: true, metadata: true },
      })
    ).toEqual([{ result: { state: 'SUPPRESSED' }, metadata: { ...input, attemptNumber: 1 } }]);
  });

  it('keeps preview read-only and excludes a subsequent purpose withdrawal from capture and delivery', async () => {
    const { api, input, db, withdraw, dispatch } = await campaign();
    expect(await api.preview(input)).toMatchObject({ prepared: 1 });
    expect(await db.pharmacyCampaignCapture.count()).toBe(0);
    expect(await db.pharmacyCampaignExclusion.count()).toBe(0);
    expect(await db.pharmacyCampaignDispatchAttempt.count()).toBe(0);
    await withdraw();
    expect(await api.capture(input)).toMatchObject({ prepared: 0, exclusions: { OPTED_OUT: 1 } });
    expect(await dispatch()).toMatchObject({ attempts: [] });
    expect(await db.pharmacyCampaignExclusion.count({ where: { reason: 'OPTED_OUT' } })).toBe(1);
    expect(await db.pharmacyMessageLog.count()).toBe(0);
  });

  it.each([
    ['withdrawal', 'OPTED_OUT'],
    ['approval withdrawn', 'WINDOW_CLOSED'],
    ['weekly cap exhausted', 'FREQUENCY_CAP'],
    ['sending paused', 'MARKETING_PAUSED'],
    ['account flagged', 'MARKETING_PAUSED'],
  ] as const)(
    'suppresses a reserved attempt after %s, including replay',
    async (change, reason) => {
      const { api, input, dispatch, withdraw, db, events, organizationId, create } =
        await campaign();
      await api.capture(input);
      if (change === 'weekly cap exhausted') {
        const other = { branchId: input.branchId, campaignId: (await create()).id };
        await api.approve(other);
        expect(await api.capture(other)).toMatchObject({ prepared: 1 });
      }
      const read = await afterReservation(async () => {
        switch (change) {
          case 'withdrawal':
            return withdraw();
          case 'approval withdrawn':
            return db.pharmacyCampaign.update({
              where: { id: input.campaignId },
              data: { status: 'REFUSED' },
            });
          case 'weekly cap exhausted':
            return db.pharmacyMarketingSendPolicy.update({
              where: { organizationId },
              data: { weeklyMax: 1 },
            });
          case 'sending paused':
            return db.pharmacyMarketingSendPolicy.update({
              where: { organizationId },
              data: { pausedAt: new Date(), pauseReason: 'BLOCK_RATE' },
            });
          case 'account flagged':
            return db.pharmacyWhatsAppAccountEvent.create({
              data: {
                organizationId,
                businessAccountId: 'synthetic',
                field: 'phone_number_quality_update',
                event: 'FLAGGED',
                severity: 'WARNING',
                occurredAt: new Date(),
                eventKey: randomUUID(),
              },
            });
        }
      });
      const batch = await api.sandboxDue({
        branchId: input.branchId,
        campaignIds: [input.campaignId],
        requestKey: 'batch',
      });
      expect(batch.results[0].result).toMatchObject({ attempted: 0, suppressed: 1, delivered: 0 });
      if (change === 'account flagged')
        await expect(dispatch('retry', true)).rejects.toThrow('Marketing sends are paused');
      else expect(await dispatch('retry', true)).toMatchObject({ suppressed: 1 });
      expect(await events()).toEqual([expect.objectContaining({ state: 'SUPPRESSED', reason })]);
      expect(
        await db.auditLog.findMany({
          where: { targetId: batch.results[0].result.attempts[0].id },
          select: { result: true },
        })
      ).toEqual([{ result: { state: 'SUPPRESSED' } }]);
      expect(read).not.toHaveBeenCalled();
    }
  );

  it('rechecks the assigned branch before the adapter, even if access is restored later', async () => {
    const { api, input, dispatch, db, events } = await campaign();
    await api.capture(input);
    const read = await afterReservation(() =>
      db.pharmacyBranchAssignment.updateMany({
        where: { branchId: input.branchId },
        data: { active: false },
      })
    );
    await expect(dispatch()).rejects.toMatchObject({ code: 'FORBIDDEN', message: branchMessage });
    expect(read).not.toHaveBeenCalled();
    await db.pharmacyBranchAssignment.updateMany({
      where: { branchId: input.branchId },
      data: { active: true },
    });
    expect(await dispatch('retry', true)).toMatchObject({ unknown: 1, delivered: 0 });
    expect(await events()).toEqual([]);
  });

  it('rechecks a withdrawal after a retry reservation and never retries the suppression', async () => {
    const { api, input, dispatch, withdraw, events } = await campaign();
    await api.capture(input);
    await api.sandbox({ ...input, requestKey: 'first', outcome: 'REJECTED' });
    const read = await afterReservation(withdraw);
    expect(await dispatch('second', true)).toMatchObject({
      failed: 1,
      suppressed: 1,
      delivered: 0,
    });
    await dispatch('third', true);
    expect(read).not.toHaveBeenCalled();
    expect(await events()).toHaveLength(2);
  });

  it('uses the permitted branch once per attempt and only retries a definite rejection with a fresh key', async () => {
    const { api, input, dispatch, db } = await campaign();
    await api.capture(input);
    const read = await afterReservation(async () => {});
    await api.sandbox({ ...input, requestKey: 'first', outcome: 'REJECTED' });
    await dispatch('first', true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await dispatch('second', true)).toMatchObject({ failed: 1, accepted: 1, delivered: 1 });
    await dispatch('third', true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await db.pharmacyCampaignDispatchAttempt.count()).toBe(2);
    expect(await db.pharmacyMessageLog.count()).toBe(0);
  });
});
