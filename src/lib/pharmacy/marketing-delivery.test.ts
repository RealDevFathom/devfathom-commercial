import { beforeEach, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type {
  PharmacyCampaignDispatchAttempt,
  PharmacyCampaignDeliveryEvent,
} from '@/generated/prisma/client';
import {
  dispatchSandboxCampaign,
  dispatchDueSandboxCampaigns,
  reconcileDelivery,
  recordMarketingCallback,
  type MarketingTransaction,
} from './marketing-delivery';

const scope = {
  organizationId: 'org-a',
  branchId: 'branch-a',
  actorId: 'owner-a',
  timezone: 'UTC',
};
const now = new Date('2026-10-06T12:00:00Z');
it('bounds explicitly selected due campaigns and refuses missing/foreign selection before dispatch', async () => {
  const findMany = vi.fn().mockResolvedValue([]);
  const tx: MarketingTransaction = async (run) =>
    run({ pharmacyCampaign: { findMany } } as unknown as ScopedDb, scope);
  await expect(
    dispatchDueSandboxCampaigns(
      tx,
      { branchId: scope.branchId, campaignIds: ['foreign'], requestKey: 'batch-a' },
      now
    )
  ).rejects.toThrow('Choose up to five');
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-a',
        branchId: 'branch-a',
        id: { in: ['foreign'] },
        status: 'CAPTURED',
        scheduledAt: { lte: now },
      }),
      take: 5,
    })
  );
});
const input = {
  branchId: scope.branchId,
  campaignId: 'campaign-a',
  requestKey: 'request-a',
  outcome: 'DELIVERED' as const,
};
let captures: Array<{ id: string; customerId: string; campaignId: string }>;
let attempts: PharmacyCampaignDispatchAttempt[];
let events: PharmacyCampaignDeliveryEvent[];
let optedOut: boolean;
let templateBody: string;
let catalog: string[];
let failPersist: boolean;
let transaction: MarketingTransaction;
let db: ScopedDb;
let index: number;
let policyRow: Record<string, unknown> | null;
let accountEvents: Array<{
  field: string;
  event: string;
  severity: string;
  restrictedUntil: Date | null;
}>;
beforeEach(() => {
  accountEvents = [];
  attempts = [];
  events = [];
  optedOut = false;
  templateBody = 'Store update. Reply STOP to opt out.';
  catalog = [];
  failPersist = false;
  index = 0;
  policyRow = null;
  captures = [{ id: 'capture-a', customerId: 'customer-a', campaignId: 'campaign-a' }];
  db = {
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'p', patientId: 'p' }]),
    pharmacyMarketingSendPolicy: { findUnique: async () => policyRow },
    pharmacyWhatsAppAccountEvent: {
      findFirst: async ({ where }: { where: { field: string } }) =>
        accountEvents.find((row) => row.field === where.field) ?? null,
    },
    pharmacyCampaignCapture: {
      findMany: async () => captures,
      findFirst: async ({ where }: { where: { id: string } }) =>
        captures.find((capture) => capture.id === where.id),
      count: async () => 0,
    },
    pharmacyCustomer: {
      findFirst: async () => ({
        patientId: 'p',
        active: true,
        patient: { dateOfBirth: null },
        whatsappOptIn: !optedOut,
      }),
    },
    patientConsent: {
      findFirst: async () => ({ granted: true, revokedAt: null, recordedAt: now }),
    },
    pharmacyCampaign: {
      findMany: async () => [{ id: input.campaignId }],
      findFirst: async () => ({
        id: 'campaign-a',
        status: 'CAPTURED',
        templateId: 't',
        segmentId: 's',
        ownerApprovedByUserId: 'owner-a',
        ownerApprovedAt: now,
        scheduledAt: now,
        promotesRegulatedItem: false,
        quietHours: { startHour: 22, endHour: 8 },
        frequencyCap: { max: 1, windowDays: 7 },
      }),
    },
    medicine: {
      findMany: async () => catalog.map((productName) => ({ productName, brandName: null })),
    },
    medicineAlias: { findMany: async () => [] },
    ingredient: { findMany: async () => [] },
    pharmacyMarketingTemplate: {
      findFirst: async () => ({
        body: templateBody,
        approvedByUserId: 'owner-a',
        approvedAt: now,
      }),
    },
    pharmacyMarketingSegment: {
      findFirst: async () => ({
        definition: { version: 1, all: [{ field: 'receiptCount', operator: 'gte', value: 1 }] },
      }),
    },
    pharmacyCampaignDispatchAttempt: {
      findMany: async ({ where }: { where: { captureId?: string } }) =>
        attempts
          .filter((attempt) => !where.captureId || attempt.captureId === where.captureId)
          .reverse()
          .map((a) => ({ ...a, events: events.filter((e) => e.attemptId === a.id) })),
      create: async ({ data }: { data: PharmacyCampaignDispatchAttempt }) => {
        const a = { ...data, id: `a-${++index}` };
        attempts.push(a);
        return { ...a, events: [] };
      },
    },
    pharmacyCampaignDeliveryEvent: {
      create: async ({ data }: { data: PharmacyCampaignDeliveryEvent }) => {
        if (failPersist) throw new Error('persistence failed');
        const e = { ...data, id: `e-${++index}` };
        events.push(e);
        return e;
      },
    },
  } as unknown as ScopedDb;
  // Serial transaction/rollback model tests orchestration only; PostgreSQL evidence is separate.
  let queue = Promise.resolve();
  transaction = <T>(run: (db: ScopedDb, resolved: typeof scope) => Promise<T>) => {
    const next = queue.then(async () => {
      const savedAttempts = [...attempts],
        savedEvents = [...events];
      try {
        return await run(db, scope);
      } catch (e) {
        attempts = savedAttempts;
        events = savedEvents;
        throw e;
      }
    });
    queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
});
it('persists one attempt under double dispatch and replay', async () => {
  await Promise.all([
    dispatchSandboxCampaign(transaction, input, now),
    dispatchSandboxCampaign(transaction, input, now),
  ]);
  const history = await dispatchSandboxCampaign(
    transaction,
    { ...input, requestKey: 'different' },
    now
  );
  expect(attempts).toHaveLength(1);
  expect(events.map((e) => e.state)).toEqual(['PROVIDER_ACCEPTED', 'DELIVERED']);
  expect(history).toMatchObject({ mode: 'SANDBOX', accepted: 1, delivered: 1 });
});
it('rechecks old captured templates for an explicit opt-out before reserving an attempt', async () => {
  templateBody = 'Store update. Stop by today.';
  await expect(dispatchSandboxCampaign(transaction, input, now)).rejects.toThrow('opt-out');
  expect(attempts).toHaveLength(0);
  expect(events).toHaveLength(0);
});

it('blocks a captured campaign before reserving an attempt if the catalogue changed', async () => {
  templateBody = 'Visit our store for Glo w-max. Reply STOP to opt out.';
  catalog = ['Glowmax Cream 30g'];
  await expect(dispatchSandboxCampaign(transaction, input, now)).rejects.toMatchObject({
    subject: 'MARKETING_CAMPAIGN',
    subjectId: 'campaign-a',
    result: { outcome: 'BLOCK' },
  });
  expect(attempts).toHaveLength(0);
  expect(events).toHaveLength(0);
});
it('auto-pauses dispatch while a WhatsApp account block is active, before any attempt', async () => {
  accountEvents = [
    {
      field: 'account_update',
      event: 'ACCOUNT_RESTRICTION',
      severity: 'BLOCK',
      restrictedUntil: new Date(now.getTime() + 86_400_000),
    },
  ];
  await expect(dispatchSandboxCampaign(transaction, input, now)).rejects.toThrow(
    'Marketing sends are paused'
  );
  expect(attempts).toHaveLength(0);
  expect(events).toHaveLength(0);
});
it('only a confirmed rejection allows a new request-key retry', async () => {
  await dispatchSandboxCampaign(transaction, { ...input, outcome: 'REJECTED' }, now);
  await dispatchSandboxCampaign(transaction, { ...input, retry: true }, now); // same key is replay
  expect(attempts).toHaveLength(1);
  await dispatchSandboxCampaign(transaction, { ...input, requestKey: 'retry-1', retry: true }, now);
  expect(attempts).toHaveLength(2);
  expect(reconcileDelivery(events)).toMatchObject({ contradictory: true, retryable: false });
});
it.each(['TIMEOUT', 'FAULT'] as const)('never retries %s', async (outcome) => {
  await dispatchSandboxCampaign(transaction, { ...input, outcome }, now);
  await dispatchSandboxCampaign(transaction, { ...input, requestKey: 'retry-1', retry: true }, now);
  expect(attempts).toHaveLength(1);
  expect(events[0].state).toBe('UNKNOWN');
});
it('leaves a committed reservation after persistence failure; retry cannot resend', async () => {
  failPersist = true;
  await expect(dispatchSandboxCampaign(transaction, input, now)).rejects.toThrow(
    'persistence failed'
  );
  expect(attempts).toHaveLength(1);
  expect(events).toHaveLength(0);
  failPersist = false;
  expect(
    await dispatchSandboxCampaign(
      transaction,
      { ...input, requestKey: 'retry-1', retry: true },
      now
    )
  ).toMatchObject({ unknown: 1 });
  expect(events).toHaveLength(0);
});
it('does not publish a delivery without its audit or repeat an unresolved reservation', async () => {
  vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(dispatchSandboxCampaign(transaction, input, now)).rejects.toThrow(
    'audit unavailable'
  );
  expect(attempts).toHaveLength(1);
  expect(events).toEqual([]);
  const replay = await dispatchSandboxCampaign(
    transaction,
    { ...input, requestKey: 'retry-after-audit-failure', retry: true },
    now
  );
  expect(replay).toMatchObject({ unknown: 1, delivered: 0 });
  expect(db.auditLog.create).toHaveBeenCalledTimes(1);
});

it.each(['TIMEOUT', 'FAULT'] as const)(
  'audits %s as unknown without recording a rejection',
  async (outcome) => {
    await dispatchSandboxCampaign(transaction, { ...input, outcome }, now);
    expect(db.auditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        targetId: attempts[0].id,
        result: { state: 'UNKNOWN' },
      }),
    });
  }
);

it('persists STOP suppression without calling the adapter', async () => {
  optedOut = true;
  const result = await dispatchSandboxCampaign(transaction, input, now);
  expect(result).toMatchObject({ attempted: 0, suppressed: 1, accepted: 0 });
  expect(events[0]).toMatchObject({ state: 'SUPPRESSED', reason: 'OPTED_OUT' });
});
it('suppresses dispatch without calling the adapter while sending is auto-paused', async () => {
  policyRow = { pausedAt: now, pauseReason: 'QUALITY_DROP' };
  const result = await dispatchSandboxCampaign(transaction, input, now);
  expect(result).toMatchObject({ attempted: 0, suppressed: 1, accepted: 0 });
  expect(events).toEqual([
    expect.objectContaining({ state: 'SUPPRESSED', reason: 'MARKETING_PAUSED' }),
  ]);
});
it('closes the dispatch window inside the organization policy quiet hours', async () => {
  policyRow = { quietStartHour: 11, quietEndHour: 13 };
  await dispatchSandboxCampaign(transaction, input, now);
  expect(events).toEqual([
    expect.objectContaining({ state: 'SUPPRESSED', reason: 'WINDOW_CLOSED' }),
  ]);
});
it('rechecks the clock for each recipient in a due batch and never repeats a suppression', async () => {
  captures.push({ id: 'capture-b', customerId: 'customer-b', campaignId: input.campaignId });
  const batch = {
    branchId: scope.branchId,
    campaignIds: [input.campaignId],
    requestKey: 'batch-a',
  };
  const before = new Date('2026-10-06T21:59:59Z');
  const cutoff = new Date('2026-10-06T22:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(before);
    const advancing: MarketingTransaction = async (run) => {
      const result = await transaction(run);
      if (events.length) vi.setSystemTime(cutoff);
      return result;
    };
    await dispatchDueSandboxCampaigns(advancing, batch);
    expect(attempts.map((a) => a.reservedAt)).toEqual([before, cutoff]);
    expect(events.map((e) => e.state)).toEqual(['PROVIDER_ACCEPTED', 'DELIVERED', 'SUPPRESSED']);
    expect(events[2]).toMatchObject({ reason: 'WINDOW_CLOSED', occurredAt: cutoff });
    vi.setSystemTime(new Date('2026-10-07T10:00:00Z'));
    await dispatchDueSandboxCampaigns(transaction, batch);
    expect(attempts).toHaveLength(2);
    expect(events).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'checks quiet hours after the reservation commits (explicit date: %s)',
  async (fixed) => {
    const before = new Date('2026-10-06T21:59:59Z');
    const cutoff = new Date('2026-10-06T22:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(before);
      const advancing: MarketingTransaction = async (run) => {
        const result = await transaction(run);
        if (attempts.length) vi.setSystemTime(cutoff);
        return result;
      };
      const result = await dispatchSandboxCampaign(advancing, input, fixed ? before : undefined);
      expect(attempts).toHaveLength(1);
      expect(attempts[0].reservedAt).toEqual(before);
      if (fixed) {
        expect(result).toMatchObject({ accepted: 1, delivered: 1, suppressed: 0 });
        expect(events.map((e) => e.occurredAt)).toEqual([before, before]);
      } else {
        expect(result).toMatchObject({ accepted: 0, delivered: 0, suppressed: 1 });
        expect(events).toEqual([
          expect.objectContaining({
            state: 'SUPPRESSED',
            reason: 'WINDOW_CLOSED',
            occurredAt: cutoff,
          }),
        ]);
      }
    } finally {
      vi.useRealTimers();
    }
  }
);

it('retains contradictory evidence regardless of callback ordering', () => {
  const rows = [
    { state: 'DELIVERED', reason: null },
    { state: 'FAILED', reason: 'PROVIDER_FAILURE' },
    { state: 'PROVIDER_ACCEPTED', reason: null },
  ];
  expect(reconcileDelivery(rows)).toEqual(reconcileDelivery([...rows].reverse()));
  expect(reconcileDelivery(rows)).toMatchObject({
    delivered: true,
    contradictory: true,
    unknown: true,
    retryable: false,
  });
});
it('binds callbacks to acceptance and rejects sender mismatch, unbound identities and replay', async () => {
  const find = vi.fn().mockResolvedValue(null);
  const create = vi.fn().mockResolvedValue({ count: 1 });
  const callbackDb = {
    pharmacyCampaignDeliveryEvent: { findFirst: find, createMany: create },
  } as unknown as ScopedDb;
  const callback = {
    senderId: 'owned',
    messageId: 'message-a',
    state: 'DELIVERED' as const,
    occurredAt: now,
  };
  expect(await recordMarketingCallback(callbackDb, 'org-a', 'other', callback, now)).toBe(
    'REJECTED'
  );
  expect(find).not.toHaveBeenCalled();
  expect(await recordMarketingCallback(callbackDb, 'org-a', 'owned', callback, now)).toBe(
    'UNBOUND'
  );
  find.mockResolvedValue({ id: 'acceptance-a', attemptId: 'attempt-a' });
  expect(await recordMarketingCallback(callbackDb, 'org-a', 'owned', callback, now)).toBe(
    'RECORDED'
  );
  expect(create.mock.calls[0][0].data).toMatchObject({
    acceptanceId: 'acceptance-a',
    attemptId: 'attempt-a',
    provider: 'meta',
    senderId: 'owned',
    providerMessageId: 'message-a',
  });
  create.mockResolvedValue({ count: 0 });
  expect(await recordMarketingCallback(callbackDb, 'org-a', 'owned', callback, now)).toBe('REPLAY');
});

it('preserves distinct retry evidence without flagging a prior definite rejection as a terminal contradiction', async () => {
  const { reconcileCapture } = await import('./marketing-delivery');
  expect(
    reconcileCapture([
      { events: [{ state: 'FAILED', reason: 'DEFINITE_REJECTION' }] },
      {
        events: [
          { state: 'PROVIDER_ACCEPTED', reason: null },
          { state: 'DELIVERED', reason: null },
        ],
      },
    ])
  ).toMatchObject({
    accepted: true,
    delivered: true,
    failed: true,
    unknown: false,
    contradictory: false,
  });
});
