import { beforeEach, describe, expect, it, vi } from 'vitest';

type LogRow = { id: string; organizationId: string; dedupeKey: string; [key: string]: unknown };
type ConsentRow = {
  patientId: string;
  purpose: string;
  channel: string;
  granted: boolean;
  revokedAt: Date | null;
  recordedAt: Date;
  version: number;
};

const store = vi.hoisted(() => ({
  wahaConnected: true,
  organizations: vi.fn(),
  refillScans: vi.fn(),
  lockCustomerConsent: vi.fn(async (): Promise<void> => undefined),
  cycles: [] as Array<Record<string, unknown>>,
  captures: [] as Array<Record<string, unknown>>,
  accounts: [] as Array<Record<string, unknown>>,
  customers: [] as Array<Record<string, unknown>>,
  consents: [] as ConsentRow[],
  logs: [] as LogRow[],
  /** Runs once, just before the next claim: another worker's insert landing first. */
  beforeClaim: null as (() => void) | null,
}));

vi.mock('@/lib/secret-crypto', () => ({ decryptSecret: () => 'synthetic-issued-key' }));

vi.mock('@/lib/entitlements', () => ({
  hasModule: () => true,
  resolveOrganizationEntitlements: async () => ({}),
}));
vi.mock('../consent-writer', () => ({
  // Row locking is covered by the message-log tests; consent writes append a version.
  lockPatientConsent: async () => undefined,
  lockCustomerConsent: store.lockCustomerConsent,
  writePatientConsent: async (
    _db: unknown,
    _organizationId: string,
    _actor: string,
    input: { patientId: string; purpose: string; channel: string; granted: boolean },
    now: Date
  ) => {
    const version =
      Math.max(
        0,
        ...store.consents
          .filter(
            (row) =>
              row.patientId === input.patientId &&
              row.purpose === input.purpose &&
              row.channel === input.channel
          )
          .map((row) => row.version)
      ) + 1;
    store.consents.push({
      ...input,
      version,
      recordedAt: now,
      revokedAt: input.granted ? null : now,
    });
  },
}));
vi.mock('../whatsapp/inbound', () => ({
  findCustomerByWhatsApp: async (_db: unknown, _organizationId: string, waId: string) =>
    store.customers.find((customer) => customer.wa === waId) ?? null,
}));
vi.mock('@/lib/tenancy/scoped-db', () => {
  const db = {
    $queryRaw: async (query: { sql: string } | TemplateStringsArray) => {
      if (Array.isArray(query) && query.join('').includes('pharmacy_waha_sessions')) {
        return store.wahaConnected ? [{ status: 'WORKING', encryptedApiKey: 'fixture' }] : [];
      }
      const { sql } = query as { sql: string };
      if (
        sql.includes('pharmacy_refill_subscription_cycles') ||
        sql.includes('pharmacy_refill_reminder_captures')
      ) {
        store.refillScans(query);
        return sql.includes('pharmacy_refill_subscription_cycles') ? store.cycles : store.captures;
      }
      if (sql.includes('pharmacy_family_accounts')) return store.accounts;
      return [{ id: 'locked' }];
    },
    organization: {
      findMany: store.organizations,
      findUnique: async () => ({ vertical: 'PHARMACY', status: 'ACTIVE', timezone: 'UTC' }),
    },
    pharmacyBranch: { findFirst: async () => ({ id: 'branch-1' }) },
    pharmacyCustomer: {
      findFirst: async ({ where }: { where: { id?: string; patientId?: string } }) =>
        store.customers.find((customer) =>
          where.id ? customer.id === where.id : customer.patientId === where.patientId
        ) ?? null,
    },
    patientConsent: {
      findFirst: async ({
        where,
      }: {
        where: { patientId: string; purpose: string; channel: string };
      }) =>
        store.consents
          .filter(
            (row) =>
              row.patientId === where.patientId &&
              row.purpose === where.purpose &&
              row.channel === where.channel
          )
          .sort((left, right) => right.version - left.version)[0] ?? null,
    },
    pharmacyMessageLog: {
      updateMany: async (args: never) =>
        (store as { denyAuthority?: boolean }).denyAuthority
          ? { count: 0 }
          : (
              await import('../../../../tests/support/whatsapp-message-log-store')
            ).applySendAuthorityUpdate(store.logs, args),
      findFirst: async ({
        where,
      }: {
        where: {
          organizationId: string;
          direction: string;
          kind: string;
          dedupeKey: { in: string[] };
          createdAt: { gte: Date; lt?: Date };
        };
      }) =>
        store.logs.find(
          (log) =>
            log.organizationId === where.organizationId &&
            (!where.direction || log.direction === where.direction) &&
            (!where.kind || log.kind === where.kind) &&
            where.dedupeKey.in.includes(log.dedupeKey) &&
            log.createdAt instanceof Date &&
            log.createdAt >= where.createdAt.gte &&
            (!where.createdAt.lt || log.createdAt < where.createdAt.lt)
        ) ?? null,
      // All fixture logs fall inside the 24-hour window.
      count: async ({
        where,
      }: {
        where: { customerId: string; direction: string; kind: string; status?: { not: string } };
      }) =>
        store.logs.filter(
          (log) =>
            log.customerId === where.customerId &&
            log.direction === where.direction &&
            log.kind === where.kind &&
            (!where.status || log.status !== where.status.not)
        ).length,
      createManyAndReturn: async ({ data }: { data: Array<Omit<LogRow, 'id'>> }) => {
        const racing = store.beforeClaim;
        store.beforeClaim = null;
        racing?.();
        const created: Array<{ id: string; dedupeKey: string }> = [];
        for (const row of data) {
          if (
            store.logs.some(
              (log) =>
                log.organizationId === row.organizationId &&
                (log.dedupeKey === row.dedupeKey ||
                  (row.customerDayKey && log.customerDayKey === row.customerDayKey))
            )
          )
            continue;
          const id = `log-${store.logs.length + 1}`;
          store.logs.push({ ...row, id } as LogRow);
          created.push({ id, dedupeKey: row.dedupeKey as string });
        }
        return created;
      },
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        const before = store.logs.length;
        store.logs = store.logs.filter((log) => !where.id.in.includes(log.id));
        return { count: before - store.logs.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: object }) => {
        const log = store.logs.find((row) => row.id === where.id)!;
        Object.assign(log, data);
        return log;
      },
    },
  };
  return {
    withPlatformDb: (run: (tx: unknown) => unknown) => run(db),
    withTenantDb: (_organizationId: string, run: (tx: unknown) => unknown) => run(db),
  };
});

import { processDueWhatsAppKhataReminders } from '../whatsapp/khata-reminders';
import {
  MockWhatsAppProvider,
  readWhatsAppConfig,
  WhatsAppProviderError,
  type WhatsAppProvider,
} from '../whatsapp/provider';
import { runSenderJob } from '../whatsapp/waha-jobs';
import {
  processDueWhatsAppRefillReminders,
  processDueSubscriptionRefillReminders,
} from '../whatsapp/refill-reminders';
import { handleInboundSmsMessage } from './inbound';
import { MockSmsProvider, readSmsConfig } from './provider';

// 30 tablets once daily from 2026-09-01: runs out 2026-10-01; 3-day lead window is open.
const NOW = new Date('2026-09-29T10:00:00.000Z');
const EARLIER = new Date('2026-09-01T09:00:00.000Z');
const whatsappConfig = readWhatsAppConfig({
  PHARMACY_WHATSAPP_TEMPLATE_REFILL_REMINDER: 'refill_due_v1',
  PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_EN: 'khata_due_en',
  PHARMACY_WHATSAPP_ORGANIZATION_ID: 'org_a',
  PHARMACY_WHATSAPP_PHONE_NUMBER_ID: 'sandbox-owner',
});
const smsConfig = readSmsConfig({ PHARMACY_SMS_ORGANIZATION_ID: 'org_a' });

function customer(whatsappOptIn: boolean | null, preferredLanguage = 'en') {
  return {
    id: 'customer-1',
    patientId: 'patient-1',
    userId: null,
    wa: '923001234567',
    active: true,
    whatsappOptIn,
    preferredLanguage,
    patient: { phone: '0300-1234567' },
  };
}

function consent(channel: 'WHATSAPP' | 'SMS', granted = true, version = 1): ConsentRow {
  return {
    patientId: 'patient-1',
    purpose: 'REMINDERS',
    channel,
    granted,
    revokedAt: granted ? null : EARLIER,
    recordedAt: EARLIER,
    version,
  };
}

const refillCapture = {
  id: 'capture-1',
  organizationId: 'org_a',
  branchId: 'branch-1',
  patientId: 'patient-1',
  medicineId: 'medicine-1',
  medicineName: 'Panadol 500 mg',
  directionsEnglish: 'one tablet once daily',
  quantityDispensed: 30,
  dispensedAt: EARLIER,
};

function failingWhatsApp(definitive: boolean): WhatsAppProvider {
  const provider = new MockWhatsAppProvider(whatsappConfig);
  provider.sendTemplate = async () => {
    throw new WhatsAppProviderError('SEND_FAILED', 'HTTP 400', definitive);
  };
  return provider;
}

beforeEach(() => {
  store.wahaConnected = true;
  store.lockCustomerConsent.mockReset();
  store.cycles = [];
  store.captures = [refillCapture];
  store.accounts = [];
  store.customers = [];
  store.consents = [];
  store.logs = [];
});

describe('refill reminders with SMS fallback', () => {
  it('sends the refill by SMS when the customer has no WhatsApp consent but SMS consent', async () => {
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
    const whatsapp = new MockWhatsAppProvider(whatsappConfig);
    const sms = new MockSmsProvider(smsConfig);

    const result = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: whatsapp,
      smsConfig,
      smsProvider: sms,
    });

    expect(result).toMatchObject({ skippedNoConsent: 0, sms: { prepared: 1 } });
    expect(whatsapp.calls).toEqual([]);
    expect(sms.calls).toEqual([
      {
        to: '923001234567',
        body: 'Your refill is due on 2026-10-01. Please visit or call your pharmacy.\nReply STOP to opt out.',
      },
    ]);
    // Transactional only: the SMS never names the medicine.
    expect(sms.calls[0]!.body).not.toMatch(/panadol/i);
    expect(store.logs).toEqual([
      expect.objectContaining({
        channel: 'SMS',
        kind: 'REFILL_REMINDER',
        dedupeKey: 'sms:refill:patient-1:medicine-1:2026-10-01',
        refillCaptureId: 'capture-1',
        status: 'IGNORED',
        error: 'MOCK_PREPARED',
      }),
    ]);

    // A repeated run cannot send the SMS twice.
    await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: whatsapp,
      smsConfig,
      smsProvider: sms,
    });
    expect(sms.calls).toHaveLength(1);
  });

  it.each([
    ['no SMS consent', [] as ConsentRow[]],
    ['revoked SMS consent', [consent('SMS', true, 1), consent('SMS', false, 2)]],
  ])('sends nothing on either channel with %s', async (_label, consents) => {
    store.customers = [customer(false)];
    store.consents = consents;
    const sms = new MockSmsProvider(smsConfig);

    const result = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig,
      smsProvider: sms,
    });

    expect(result).toMatchObject({ skippedNoConsent: 1, sms: { prepared: 0 } });
    expect(sms.calls).toEqual([]);
    expect(store.logs).toEqual([]);
  });

  it('does not use SMS when the sender is not bound to the organization', async () => {
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
    const unbound = readSmsConfig({ PHARMACY_SMS_ORGANIZATION_ID: 'org_b' });
    const sms = new MockSmsProvider(unbound);

    await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig: unbound,
      smsProvider: sms,
    });
    expect(sms.calls).toEqual([]);
  });

  it('never sends SMS when WhatsApp consent exists and the send succeeds', async () => {
    store.customers = [customer(true)];
    store.consents = [consent('WHATSAPP'), consent('SMS')];
    const whatsapp = new MockWhatsAppProvider(whatsappConfig);
    const sms = new MockSmsProvider(smsConfig);

    await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: whatsapp,
      smsConfig,
      smsProvider: sms,
    });
    expect(whatsapp.calls).toHaveLength(1);
    expect(sms.calls).toEqual([]);
  });

  it('falls back to SMS after a permanent WhatsApp failure only', async () => {
    store.customers = [customer(true)];
    store.consents = [consent('WHATSAPP'), consent('SMS')];
    const sms = new MockSmsProvider(smsConfig);

    const permanent = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: failingWhatsApp(true),
      smsConfig,
      smsProvider: sms,
    });
    expect(permanent).toMatchObject({ failed: 1, sms: { prepared: 1 } });
    expect(sms.calls).toHaveLength(1);

    store.logs = [];
    const transientSms = new MockSmsProvider(smsConfig);
    const transient = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: failingWhatsApp(false),
      smsConfig,
      smsProvider: transientSms,
    });
    expect(transient).toMatchObject({ unknown: 1, sms: { prepared: 0 } });
    expect(transientSms.calls).toEqual([]);
  });
});

describe('an SMS another attempt already holds', () => {
  it('counts as a duplicate: the provider is not called and nothing fails', async () => {
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
    const whatsapp = new MockWhatsAppProvider(whatsappConfig);
    const sms = new MockSmsProvider(smsConfig);
    (store as { denyAuthority?: boolean }).denyAuthority = true;
    try {
      const result = await processDueWhatsAppRefillReminders({
        now: NOW,
        config: whatsappConfig,
        provider: whatsapp,
        smsConfig,
        smsProvider: sms,
      });
      expect(result).toMatchObject({
        sms: { duplicate: 1, prepared: 0, sent: 0, unknown: 0, failed: 0 },
      });
      expect(sms.calls).toEqual([]);
      expect(whatsapp.calls).toEqual([]);
    } finally {
      (store as { denyAuthority?: boolean }).denyAuthority = false;
    }
  });
});

describe('SMS fallback guards', () => {
  it('keeps the one-reminder-per-customer-per-day limit across medicines', async () => {
    store.captures = [
      refillCapture,
      { ...refillCapture, id: 'capture-2', medicineId: 'medicine-2' },
    ];
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
    const sms = new MockSmsProvider(smsConfig);

    await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig,
      smsProvider: sms,
    });

    expect(sms.calls).toHaveLength(1);
    expect(store.logs).toHaveLength(1);
  });

  it('runs SMS-only when WhatsApp is not configured at all', async () => {
    store.customers = [customer(true)];
    store.consents = [consent('WHATSAPP'), consent('SMS')];
    const unconfigured = readWhatsAppConfig({});
    const whatsapp = new MockWhatsAppProvider(unconfigured);
    const sms = new MockSmsProvider(smsConfig);

    const refill = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: unconfigured,
      provider: whatsapp,
      smsConfig,
      smsProvider: sms,
    });
    expect(refill).toMatchObject({ configured: false, scanned: 1, sms: { prepared: 1 } });

    store.captures = [];
    store.logs = [];
    store.accounts = [
      {
        familyAccountId: 'family-1',
        organizationId: 'org_a',
        branchId: 'branch-1',
        displayName: 'Khan family',
        payerCustomerId: 'customer-1',
        balanceMinor: 250_000,
        oldestOverdueAt: EARLIER,
      },
    ];
    const khata = await processDueWhatsAppKhataReminders({
      now: NOW,
      config: unconfigured,
      provider: whatsapp,
      smsConfig,
      smsProvider: sms,
    });
    expect(khata).toMatchObject({ configured: false, scanned: 1, sms: { prepared: 1 } });
    expect(whatsapp.calls).toEqual([]);
    expect(sms.calls).toHaveLength(2);
  });
});

describe('khata reminders with SMS fallback', () => {
  it('sends the Urdu khata SMS when WhatsApp consent is missing', async () => {
    store.captures = [];
    store.accounts = [
      {
        familyAccountId: 'family-1',
        organizationId: 'org_a',
        branchId: 'branch-1',
        displayName: 'Khan family',
        payerCustomerId: 'customer-1',
        balanceMinor: 250_000,
        oldestOverdueAt: EARLIER,
      },
    ];
    store.customers = [customer(null, 'ur')];
    store.consents = [consent('SMS')];
    const sms = new MockSmsProvider(smsConfig);

    const result = await processDueWhatsAppKhataReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig,
      smsProvider: sms,
    });

    expect(result).toMatchObject({ skippedNoConsent: 0, sms: { prepared: 1 } });
    expect(sms.calls).toHaveLength(1);
    expect(sms.calls[0]!.body).toContain('کھاتے');
    expect(sms.calls[0]!.body).toContain('2500.00');
    expect(sms.calls[0]!.body).toContain('بند کرنے کے لیے STOP لکھیں۔');
    expect(store.logs[0]).toMatchObject({ channel: 'SMS', kind: 'KHATA_REMINDER' });
  });
});

describe('DEV-899 khata SMS during a mixed-version rollout', () => {
  // An older worker computes the UTC epoch week of the same instant.
  const OLD_SMS_KEY = `sms:khata:family-1:w${Math.floor(NOW.getTime() / (7 * 86_400_000))}`;

  beforeEach(() => {
    store.captures = [];
    store.logs = [];
    store.beforeClaim = null;
    store.accounts = [
      {
        familyAccountId: 'family-1',
        organizationId: 'org_a',
        branchId: 'branch-1',
        displayName: 'Khan family',
        payerCustomerId: 'customer-1',
        balanceMinor: 250_000,
        oldestOverdueAt: EARLIER,
      },
    ];
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
  });

  const run = (sms: MockSmsProvider) =>
    processDueWhatsAppKhataReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig,
      smsProvider: sms,
    });

  it('claims the old-format SMS key with the new one', async () => {
    const sms = new MockSmsProvider(smsConfig);
    await expect(run(sms)).resolves.toMatchObject({ sms: { prepared: 1 } });
    expect(sms.calls).toHaveLength(1);
    expect(store.logs.map((log) => log.dedupeKey)).toEqual([
      'sms:khata:family-1:w2026-40',
      OLD_SMS_KEY,
    ]);
    expect(store.logs[0]).toMatchObject({ channel: 'SMS', customerId: 'customer-1' });
    expect(store.logs[0]!.error).not.toBe('DEDUPE_ALIAS');
    expect(store.logs[1]).toMatchObject({
      channel: 'SMS',
      direction: 'OUTBOUND',
      kind: 'KHATA_REMINDER',
      status: 'IGNORED',
      error: 'DEDUPE_ALIAS',
    });
    expect(store.logs[1]).not.toHaveProperty('customerId');
  });

  it('sends no SMS when an older worker claims the old-format key after the legacy read', async () => {
    // The payer changed between the two scans, so the older worker locked another patient.
    store.beforeClaim = () =>
      store.logs.push({
        id: 'old-worker',
        organizationId: 'org_a',
        channel: 'SMS',
        direction: 'OUTBOUND',
        kind: 'KHATA_REMINDER',
        status: 'PENDING',
        customerId: 'customer-2',
        createdAt: NOW,
        dedupeKey: OLD_SMS_KEY,
      });
    const sms = new MockSmsProvider(smsConfig);

    await expect(run(sms)).resolves.toMatchObject({ sms: { prepared: 0, duplicate: 1 } });
    expect(sms.calls).toEqual([]);
    expect(store.logs.map((log) => log.id)).toEqual(['old-worker']);
  });
});

describe('inbound SMS STOP / START', () => {
  const stop = {
    providerMessageId: 'sms-1',
    from: '923001234567',
    text: 'STOP',
    receivedAt: new Date('2026-09-29T09:00:00.000Z'),
  };

  it('STOP withdraws SMS reminders and promotional consent, acknowledges, and blocks the fallback', async () => {
    store.customers = [customer(null)];
    store.consents = [
      consent('SMS'),
      { ...consent('SMS'), purpose: 'MARKETING' },
      { ...consent('WHATSAPP'), purpose: 'REMINDERS' },
    ];
    const sms = new MockSmsProvider(smsConfig);

    await expect(handleInboundSmsMessage('org_a', sms, stop, NOW)).resolves.toBe('OPTED_OUT');
    await expect(handleInboundSmsMessage('org_a', sms, stop, NOW)).resolves.toBe('DUPLICATE');

    const latest = (purpose: string, channel: string) =>
      store.consents
        .filter((row) => row.purpose === purpose && row.channel === channel)
        .sort((left, right) => right.version - left.version)[0];
    expect(latest('REMINDERS', 'SMS')).toMatchObject({ granted: false, version: 2 });
    expect(latest('MARKETING', 'SMS')).toMatchObject({ granted: false, version: 2 });
    // Service consent on another channel is untouched.
    expect(latest('REMINDERS', 'WHATSAPP')).toMatchObject({ granted: true, version: 1 });
    expect(sms.calls).toEqual([{ to: '923001234567', body: expect.stringContaining('START') }]);
    expect(store.logs).toEqual([
      expect.objectContaining({ channel: 'SMS', direction: 'INBOUND', kind: 'OPT_OUT' }),
      expect.objectContaining({ channel: 'SMS', direction: 'OUTBOUND', kind: 'CONSENT_ACK' }),
    ]);

    const reminders = new MockSmsProvider(smsConfig);
    const result = await processDueWhatsAppRefillReminders({
      now: NOW,
      config: whatsappConfig,
      provider: new MockWhatsAppProvider(whatsappConfig),
      smsConfig,
      smsProvider: reminders,
    });
    expect(result).toMatchObject({ skippedNoConsent: 1 });
    expect(reminders.calls).toEqual([]);
  });

  it('a delayed older START cannot override a newer STOP when consent was already withdrawn', async () => {
    store.customers = [customer(null)];
    store.consents = [consent('SMS', true, 1), consent('SMS', false, 2)];
    const sms = new MockSmsProvider(smsConfig);

    await expect(
      handleInboundSmsMessage(
        'org_a',
        sms,
        {
          ...stop,
          providerMessageId: 'sms-late-stop',
          receivedAt: new Date('2026-09-29T09:30:00Z'),
        },
        NOW
      )
    ).resolves.toBe('OPTED_OUT');
    await expect(
      handleInboundSmsMessage(
        'org_a',
        sms,
        {
          ...stop,
          providerMessageId: 'sms-early-start',
          text: 'START',
          receivedAt: new Date('2026-09-29T09:15:00Z'),
        },
        NOW
      )
    ).resolves.toBe('STALE_CONSENT');
    const latest = store.consents
      .filter((row) => row.purpose === 'REMINDERS' && row.channel === 'SMS')
      .sort((left, right) => right.version - left.version)[0];
    expect(latest).toMatchObject({ granted: false, version: 3 });
  });

  it('START re-grants SMS reminders only', async () => {
    store.customers = [customer(null)];
    store.consents = [consent('SMS', false)];
    const sms = new MockSmsProvider(smsConfig);

    await expect(
      handleInboundSmsMessage(
        'org_a',
        sms,
        { ...stop, providerMessageId: 'sms-2', text: 'start' },
        NOW
      )
    ).resolves.toBe('OPTED_IN');
    expect(store.consents.at(-1)).toMatchObject({
      purpose: 'REMINDERS',
      channel: 'SMS',
      granted: true,
      version: 2,
    });
    expect(store.consents.some((row) => row.purpose === 'MARKETING')).toBe(false);
  });

  it('ignores unknown senders and non-keyword text', async () => {
    const sms = new MockSmsProvider(smsConfig);
    await expect(handleInboundSmsMessage('org_a', sms, stop, NOW)).resolves.toBe('UNKNOWN_SENDER');
    store.customers = [customer(null)];
    await expect(
      handleInboundSmsMessage(
        'org_a',
        sms,
        { ...stop, providerMessageId: 'sms-3', text: 'hello' },
        NOW
      )
    ).resolves.toBe('IGNORED');
    expect(sms.calls).toEqual([]);
  });
});

describe('independent SMS sender when WAHA is disconnected', () => {
  const config = readWhatsAppConfig({
    PHARMACY_WHATSAPP_PROVIDER: 'waha',
    PHARMACY_WAHA_REFILL_EN: 'Your refill is due on {{1}}.',
    PHARMACY_WAHA_KHATA_EN: 'Dear {{1}}, your overdue balance is {{2}}.',
  });
  const account = { organizationId: 'org_a', branchId: 'branch-1', familyAccountId: 'family-1' };
  beforeEach(() => {
    store.wahaConnected = false;
    store.accounts = [
      {
        ...account,
        displayName: 'Synthetic family',
        payerCustomerId: 'customer-1',
        balanceMinor: 250_000,
        oldestOverdueAt: EARLIER,
      },
    ];
    store.cycles = [
      {
        ...refillCapture,
        id: 'cycle-1',
        dueAt: new Date('2026-10-01T09:00:00Z'),
        reminderLeadDays: 3,
      },
    ];
    store.customers = [customer(null)];
    store.consents = [consent('SMS')];
  });

  it('includes just the bound SMS sender alongside connected tenants in scheduled khata discovery', async () => {
    vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
    vi.stubEnv('PHARMACY_SMS_PROVIDER', 'mock');
    vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', 'org_a');
    store.organizations.mockResolvedValueOnce([{ id: 'org_b' }, { id: 'org_a' }]);
    const sms = new MockSmsProvider(smsConfig);
    const run = vi.fn((options: { limit: number; config?: typeof config }) =>
      processDueWhatsAppKhataReminders({ ...options, now: NOW, smsProvider: sms })
    );
    try {
      const result = await runSenderJob(1, run, { includeSmsSender: true });
      expect(store.organizations).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isDemo: false,
            vertical: 'PHARMACY',
            OR: [{ pharmacyWahaConnected: true }, { id: 'org_a' }],
          }),
        })
      );
      expect(run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          connected: false,
          config: expect.objectContaining({ organizationId: 'org_a' }),
        })
      );
      expect(result).toMatchObject({ configured: false, scanned: 1, sms: { prepared: 1 } });
      expect(sms.calls).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('discovers both refill sources for the SMS tenant even when WhatsApp consent is still granted', async () => {
    store.customers = [customer(true)];
    store.consents.push(consent('WHATSAPP'));
    store.refillScans.mockClear();
    const sms = new MockSmsProvider(smsConfig);
    const options = { now: NOW, config, smsConfig, smsProvider: sms };
    await processDueWhatsAppRefillReminders(options);
    await processDueSubscriptionRefillReminders(options);
    expect(store.refillScans).toHaveBeenCalledTimes(2);
    for (const [query] of store.refillScans.mock.calls) {
      expect(query.sql).toMatch(/org\."pharmacyWahaConnected" OR .*org\.id = \?/);
      expect(query.values).toContain('org_a');
    }
    // One customer receives at most one refill SMS across both sources.
    expect(sms.calls).toHaveLength(1);
    expect(store.logs).toMatchObject([{ channel: 'SMS', refillCaptureId: 'capture-1' }]);
  });

  it.each([
    ['en', 'ur'],
    ['ur', 'en'],
  ])('cancels a claimed Khata SMS once when language changes from %s to %s', async (from, to) => {
    store.customers = [customer(null, from)];
    const sms = new MockSmsProvider(smsConfig);
    const provider = new MockWhatsAppProvider(config);
    const run = () =>
      processDueWhatsAppKhataReminders({
        now: NOW,
        config,
        provider,
        smsConfig,
        smsProvider: sms,
        account,
      });
    // A preference update commits after the SMS claim, just before the locked send-time read.
    store.lockCustomerConsent.mockImplementationOnce(async () => {
      expect(store.logs[0]).toMatchObject({
        channel: 'SMS',
        kind: 'KHATA_REMINDER',
        status: 'PENDING',
      });
      store.customers = [customer(null, to)];
    });

    expect(await run()).toMatchObject({
      failed: 0,
      sms: { failed: 1, sent: 0, prepared: 0, unknown: 0, duplicate: 0 },
    });
    expect(store.logs[0]).toMatchObject({
      status: 'CANCELLED_STALE',
      error: 'LANGUAGE_CHANGED_BEFORE_SEND',
    });
    const firstClaim = store.logs.map((row) => ({ ...row }));
    expect(await run()).toMatchObject({ failed: 0, sms: { failed: 0, sent: 0, prepared: 0 } });
    expect(store.logs).toEqual(firstClaim);
    expect(sms.calls).toEqual([]);
    expect(provider.calls).toEqual([]);
  });

  it.each(['owner khata', 'capture', 'subscription'])(
    'prepares %s once without claiming WhatsApp',
    async (kind) => {
      const sms = new MockSmsProvider(smsConfig);
      const options = { now: NOW, config, smsConfig, smsProvider: sms };
      const run = () =>
        kind === 'owner khata'
          ? processDueWhatsAppKhataReminders({ ...options, account })
          : kind === 'capture'
            ? processDueWhatsAppRefillReminders(options)
            : processDueSubscriptionRefillReminders(options);
      expect(await run()).toMatchObject({ scanned: 1, sent: 0, sms: { prepared: 1, failed: 0 } });
      await run();
      expect(sms.calls).toHaveLength(1);
      if (kind === 'owner khata')
        expect(sms.calls[0]!.body).toContain('of your pharmacy account is overdue');
      expect(sms.calls[0]!.body).toContain('STOP');
      expect(sms.calls[0]!.body).not.toMatch(/Panadol|medicine-1/i);
      expect(store.logs.every((row) => row.channel === 'SMS')).toBe(true);
    }
  );

  it.each([
    'other tenant',
    'disabled',
    'quiet hours',
    'SMS STOP',
    'missing consent',
    'inactive',
    'unknown WhatsApp outcome',
  ])('does not send after %s', async (scenario) => {
    const sms = new MockSmsProvider(smsConfig);
    if (scenario === 'SMS STOP') store.consents.push(consent('SMS', false, 2));
    if (scenario === 'missing consent') store.consents = [];
    if (scenario === 'inactive') store.customers[0]!.active = false;
    if (scenario === 'unknown WhatsApp outcome') {
      for (const kind of ['KHATA_REMINDER', 'REFILL_REMINDER'])
        store.logs.push({
          id: kind,
          organizationId: 'org_a',
          customerId: 'customer-1',
          kind,
          channel: 'WHATSAPP',
          direction: 'OUTBOUND',
          dedupeKey: kind,
          status: 'PENDING',
          error: 'UNKNOWN_PROVIDER_OUTCOME',
          createdAt: NOW,
        });
    }
    const opts = {
      config,
      now: scenario === 'quiet hours' ? new Date('2026-09-29T08:59:00Z') : NOW,
      smsConfig:
        scenario === 'other tenant'
          ? { ...smsConfig, organizationId: 'org_b' }
          : scenario === 'disabled'
            ? { ...smsConfig, provider: 'disabled' as const }
            : smsConfig,
      smsProvider: sms,
    };
    await processDueWhatsAppKhataReminders({ ...opts, account });
    await processDueWhatsAppRefillReminders(opts);
    await processDueSubscriptionRefillReminders(opts);
    expect(sms.calls).toEqual([]);
    expect(store.logs.some((log) => log.channel === 'SMS')).toBe(false);
  });
});

describe('WAHA refill delivery at the reminder entry point', () => {
  it.each([
    ['absent', true, 1],
    ['ambiguous', true, 0],
    ['absent', false, 0],
  ] as const)('handles %s with SMS consent %s', async (outcome, allowed, expected) => {
    const { WahaWhatsAppProvider } = await import('../whatsapp/waha-provider');
    const send = vi
      .spyOn(WahaWhatsAppProvider.prototype, 'sendTemplate')
      .mockRejectedValue(
        new WhatsAppProviderError(
          outcome === 'absent' ? 'NOT_ON_WHATSAPP' : 'SEND_FAILED',
          undefined,
          outcome === 'absent'
        )
      );
    try {
      store.captures = [refillCapture];
      store.customers = [customer(true)];
      store.consents = [consent('WHATSAPP'), consent('SMS', allowed)];
      const config = readWhatsAppConfig({
        PHARMACY_WHATSAPP_PROVIDER: 'waha',
        PHARMACY_WAHA_REFILL_EN: 'Your refill is due on {{1}}.',
      });
      const sms = new MockSmsProvider(smsConfig);
      await processDueWhatsAppRefillReminders({ now: NOW, config, smsConfig, smsProvider: sms });
      expect(send).toHaveBeenCalledTimes(1);
      expect(sms.calls).toHaveLength(expected);
    } finally {
      send.mockRestore();
    }
  });
});
