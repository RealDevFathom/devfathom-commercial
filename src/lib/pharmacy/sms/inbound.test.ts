import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { handleInboundSmsMessage } from './inbound';
import { SMS_REPLIES } from './messages';
import type { SmsInboundMessage, SmsProvider } from './provider';

const h = vi.hoisted(() => ({
  withTenantDb: vi.fn(),
  findCustomer: vi.fn(),
  claim: vi.fn(),
  update: vi.fn(),
  findConsent: vi.fn(),
  lock: vi.fn(),
  write: vi.fn(),
  sendAndLog: vi.fn(),
}));

vi.mock('@/lib/tenancy/scoped-db', () => ({ withTenantDb: h.withTenantDb }));
vi.mock('../whatsapp/inbound', () => ({ findCustomerByWhatsApp: h.findCustomer }));
vi.mock('../whatsapp/message-log', () => ({
  claimMessageLogInTransaction: h.claim,
  sendAndLog: h.sendAndLog,
}));
vi.mock('../consent-writer', () => ({
  lockCustomerConsent: h.lock,
  writePatientConsent: h.write,
}));

const organizationId = 'synthetic-pharmacy';
const customer = {
  id: 'synthetic-customer',
  patientId: 'synthetic-patient',
  userId: 'synthetic-user',
};
const from = '12025550100';
const now = new Date('2026-11-01T12:00:00.000Z');
const day = 86_400_000;
const db = {
  pharmacyMessageLog: { update: h.update },
  patientConsent: { findFirst: h.findConsent },
} as unknown as ScopedDb;
const send = vi.fn<SmsProvider['send']>();
const provider: SmsProvider = {
  name: 'mock',
  send,
  parseInbound: vi.fn(),
  verifyWebhook: vi.fn(),
};

function message(text: string, ageMs = 0): SmsInboundMessage {
  return { providerMessageId: 'synthetic-event', from, text, receivedAt: new Date(+now - ageMs) };
}

function expectNoConsentOrAck() {
  expect(h.lock).not.toHaveBeenCalled();
  expect(h.findConsent).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.sendAndLog).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  h.withTenantDb.mockImplementation(async (_org: string, run: (tx: ScopedDb) => Promise<unknown>) =>
    run(db)
  );
  h.findCustomer.mockResolvedValue(customer);
  h.claim.mockResolvedValue('synthetic-inbound-log');
  h.findConsent.mockResolvedValue(null);
  h.sendAndLog.mockImplementation(async (_claim: unknown, deliver: () => Promise<unknown>) =>
    deliver()
  );
  send.mockResolvedValue({ providerMessageId: 'mock-sms-1', acceptedByProvider: false });
});

afterEach(() => vi.useRealTimers());

describe('handleInboundSmsMessage', () => {
  it('claims an inbound START, locks the customer and grants only SMS reminders before acknowledging', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const start = message('  sTaRt  ');
    const timeline: string[] = [];
    h.withTenantDb.mockImplementation(
      async (_org: string, run: (tx: ScopedDb) => Promise<unknown>) => {
        const result = await run(db);
        timeline.push('committed');
        return result;
      }
    );
    h.lock.mockImplementation(() => timeline.push('locked'));
    h.write.mockImplementation(() => timeline.push('consent written'));
    send.mockImplementation(async () => {
      timeline.push('acknowledged');
      return { providerMessageId: 'mock-sms-1', acceptedByProvider: false };
    });
    await expect(handleInboundSmsMessage(organizationId, provider, start)).resolves.toBe(
      'OPTED_IN'
    );
    expect(h.withTenantDb).toHaveBeenCalledExactlyOnceWith(organizationId, expect.any(Function));
    expect(h.findCustomer).toHaveBeenCalledExactlyOnceWith(db, organizationId, from);
    expect(h.claim).toHaveBeenCalledExactlyOnceWith(db, {
      organizationId,
      channel: 'SMS',
      direction: 'INBOUND',
      status: 'RECEIVED',
      kind: 'OPT_IN',
      dedupeKey: 'sms-in:synthetic-event',
      phoneLast4: '0100',
      providerMessageId: 'synthetic-event',
      customerId: customer.id,
    });
    expect(h.lock).toHaveBeenCalledExactlyOnceWith(db, organizationId, customer.id);
    expect(h.findConsent).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId,
        patientId: customer.patientId,
        purpose: 'REMINDERS',
        channel: 'SMS',
      },
      orderBy: [{ version: 'desc' }, { id: 'asc' }],
      select: { granted: true, revokedAt: true, recordedAt: true },
    });
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      db,
      organizationId,
      customer.userId,
      {
        patientId: customer.patientId,
        purpose: 'REMINDERS',
        channel: 'SMS',
        granted: true,
        source: 'REPLY',
      },
      now
    );
    expect(timeline).toEqual(['locked', 'consent written', 'committed', 'acknowledged']);
    expect(h.sendAndLog).toHaveBeenCalledExactlyOnceWith(
      {
        organizationId,
        channel: 'SMS',
        kind: 'CONSENT_ACK',
        dedupeKey: 'sms-out:synthetic-event',
        customerId: customer.id,
        phoneLast4: '0100',
      },
      expect.any(Function)
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: from, body: SMS_REPLIES.optedIn });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('refuses replay even if the duplicate has a different keyword', async () => {
    h.claim.mockResolvedValue(null);
    await expect(handleInboundSmsMessage(organizationId, provider, message('STOP'))).resolves.toBe(
      'DUPLICATE'
    );
    expect(h.update).not.toHaveBeenCalled();
    expectNoConsentOrAck();
  });

  it('looks up a sender in the requested business only and logs an unknown sender without replying', async () => {
    const other = 'other-synthetic-pharmacy';
    h.findCustomer.mockImplementation(async (_db: ScopedDb, org: string) =>
      org === organizationId ? customer : null
    );
    await expect(handleInboundSmsMessage(other, provider, message('STOP'))).resolves.toBe(
      'UNKNOWN_SENDER'
    );
    expect(h.findCustomer).toHaveBeenCalledExactlyOnceWith(db, other, from);
    expect(h.claim).toHaveBeenCalledExactlyOnceWith(
      db,
      expect.objectContaining({
        organizationId: other,
        customerId: null,
        kind: 'OPT_OUT',
        phoneLast4: '0100',
      })
    );
    expect(h.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'synthetic-inbound-log' },
      data: { status: 'IGNORED', error: 'UNKNOWN_SENDER' },
    });
    expectNoConsentOrAck();
  });

  it.each(['', '  ', 'synthetic order request', 'please START', 'STOP now'])(
    'does not treat %j as a consent keyword or order',
    async (text) => {
      await expect(handleInboundSmsMessage(organizationId, provider, message(text))).resolves.toBe(
        'IGNORED'
      );
      expect(h.claim).toHaveBeenCalledExactlyOnceWith(
        db,
        expect.objectContaining({
          kind: 'ORDER_REQUEST',
          customerId: customer.id,
        })
      );
      expect(h.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'synthetic-inbound-log' },
        data: { status: 'IGNORED', error: 'SMS_TEXT_NOT_HANDLED' },
      });
      expectNoConsentOrAck();
    }
  );

  it.each([new Date(NaN), new Date(+now + 1)])(
    'rejects an invalid or future consent timestamp %s',
    async (receivedAt) => {
      await expect(
        handleInboundSmsMessage(organizationId, provider, { ...message('STOP'), receivedAt }, now)
      ).rejects.toThrow('Invalid consent timestamp.');
      expect(h.update).not.toHaveBeenCalled();
      expectNoConsentOrAck();
    }
  );

  it.each([0, 1])(
    'ignores START when the last event is %i ms newer (including equality)',
    async (offset) => {
      const start = message('START', 20);
      h.findConsent.mockResolvedValue({
        granted: false,
        revokedAt: start.receivedAt,
        recordedAt: new Date(+start.receivedAt + offset),
      });
      await expect(handleInboundSmsMessage(organizationId, provider, start, now)).resolves.toBe(
        'STALE_CONSENT'
      );
      expect(h.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'synthetic-inbound-log' },
        data: { status: 'IGNORED', error: 'STALE_CONSENT' },
      });
      expect(h.write).not.toHaveBeenCalled();
      expect(h.sendAndLog).not.toHaveBeenCalled();
    }
  );

  it('accepts START after an older revocation and attributes it to the last four digits if unlinked', async () => {
    h.findCustomer.mockResolvedValue({ ...customer, userId: null });
    h.findConsent.mockResolvedValue({
      granted: true,
      revokedAt: new Date(+now - 10),
      recordedAt: new Date(+now - 10),
    });
    await expect(
      handleInboundSmsMessage(organizationId, provider, message('شروع کریں'), now)
    ).resolves.toBe('OPTED_IN');
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      db,
      organizationId,
      'sms:0100',
      {
        patientId: customer.patientId,
        purpose: 'REMINDERS',
        channel: 'SMS',
        granted: true,
        source: 'REPLY',
      },
      now
    );
  });

  it('records and acknowledges START for a currently effective older grant', async () => {
    h.findConsent.mockResolvedValue({
      granted: true,
      revokedAt: null,
      recordedAt: new Date(+now - 1),
    });
    await expect(
      handleInboundSmsMessage(organizationId, provider, message('START'), now)
    ).resolves.toBe('OPTED_IN');
    // The newer START time must be stored, or a delayed older STOP would win.
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      db,
      organizationId,
      customer.userId,
      {
        patientId: customer.patientId,
        purpose: 'REMINDERS',
        channel: 'SMS',
        granted: true,
        source: 'REPLY',
      },
      now
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: from, body: SMS_REPLIES.optedIn });
  });

  it('applies STOP to SMS reminders and every channel of both promotional purposes', async () => {
    const stop = message('بند کریں', 10);
    h.findConsent.mockResolvedValue({
      granted: true,
      revokedAt: null,
      recordedAt: stop.receivedAt,
    });
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'OPTED_OUT'
    );
    const pairs = [
      ['REMINDERS', 'SMS'],
      ...['MARKETING', 'LOYALTY'].flatMap((purpose) =>
        ['WHATSAPP', 'SMS', 'EMAIL', 'PHONE', 'IN_PERSON'].map((channel) => [purpose, channel])
      ),
    ];
    expect(h.findConsent.mock.calls.map(([{ where }]) => where)).toEqual(
      pairs.map(([purpose, channel]) => ({
        organizationId,
        patientId: customer.patientId,
        purpose,
        channel,
      }))
    );
    expect(h.write.mock.calls).toEqual(
      pairs.map(([purpose, channel]) => [
        db,
        organizationId,
        customer.userId,
        { patientId: customer.patientId, purpose, channel, granted: false, source: 'REPLY' },
        stop.receivedAt,
      ])
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: from, body: SMS_REPLIES.optedOut });
  });

  it('records a newer STOP even after an SMS refusal but preserves newer or already withdrawn promotional consent', async () => {
    const stop = message('STOP', 10);
    const older = new Date(+stop.receivedAt - 1);
    const newer = new Date(+stop.receivedAt + 1);
    h.findConsent
      .mockResolvedValue(null)
      .mockResolvedValueOnce({ granted: false, revokedAt: older, recordedAt: older })
      .mockResolvedValueOnce({ granted: true, revokedAt: null, recordedAt: newer })
      .mockResolvedValueOnce({ granted: false, revokedAt: older, recordedAt: older })
      .mockResolvedValueOnce({ granted: true, revokedAt: older, recordedAt: older });
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'OPTED_OUT'
    );
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      db,
      organizationId,
      customer.userId,
      {
        patientId: customer.patientId,
        purpose: 'REMINDERS',
        channel: 'SMS',
        granted: false,
        source: 'REPLY',
      },
      stop.receivedAt
    );
  });

  it('does not let delayed STOP overwrite a newer SMS grant, and does not acknowledge it', async () => {
    const stop = message('STOP', 10);
    h.findConsent.mockResolvedValueOnce({
      granted: true,
      revokedAt: null,
      recordedAt: new Date(+stop.receivedAt + 1),
    });
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'STALE_CONSENT'
    );
    expect(h.write).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'synthetic-inbound-log' },
      data: { status: 'IGNORED', error: 'STALE_CONSENT' },
    });
    expect(h.sendAndLog).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('still withdraws older promotional grants but sends no opt-out text when a newer START stands', async () => {
    const stop = message('STOP', 10);
    h.findConsent
      .mockResolvedValueOnce({
        granted: true,
        revokedAt: null,
        recordedAt: new Date(+stop.receivedAt + 1),
      })
      .mockResolvedValueOnce({ granted: true, revokedAt: null, recordedAt: new Date(0) });
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'STALE_CONSENT'
    );
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      db,
      organizationId,
      customer.userId,
      {
        patientId: customer.patientId,
        purpose: 'MARKETING',
        channel: 'WHATSAPP',
        granted: false,
        source: 'REPLY',
      },
      stop.receivedAt
    );
    expect(h.sendAndLog).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [day - 1, 1],
    [day, 0],
    [day + 1, 0],
    [+now, 0],
  ])(
    'acknowledges a STOP aged %i ms exactly %i times without dropping the consent event',
    async (age, acknowledgements) => {
      const stop = message('STOP', age);
      await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
        'OPTED_OUT'
      );
      expect(h.write).toHaveBeenCalledExactlyOnceWith(
        db,
        organizationId,
        customer.userId,
        {
          patientId: customer.patientId,
          purpose: 'REMINDERS',
          channel: 'SMS',
          granted: false,
          source: 'REPLY',
        },
        stop.receivedAt
      );
      expect(h.sendAndLog).toHaveBeenCalledTimes(acknowledgements);
      expect(send).toHaveBeenCalledTimes(acknowledgements);
    }
  );

  it.each(['consent write', 'transaction commit'])(
    'does not acknowledge if %s fails',
    async (stage) => {
      const failure = new Error(`Synthetic ${stage} failure`);
      if (stage === 'consent write') h.write.mockRejectedValue(failure);
      else
        h.withTenantDb.mockImplementation(
          async (_org: string, run: (tx: ScopedDb) => Promise<unknown>) => {
            await run(db);
            throw failure;
          }
        );
      await expect(
        handleInboundSmsMessage(organizationId, provider, message('START'), now)
      ).rejects.toBe(failure);
      expect(h.sendAndLog).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );
});
