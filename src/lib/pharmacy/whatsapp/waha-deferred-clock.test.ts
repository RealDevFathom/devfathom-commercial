// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { WahaClient } from './waha-client';
import { runDeferredSenderJob } from './waha-deferred';

const customer = {
  id: 'customer',
  patientId: 'patient',
  active: true,
  whatsappOptIn: true,
  patient: { phone: '923000000000' },
};

vi.mock('@/lib/secret-crypto', () => ({ decryptSecret: (value: string) => value }));
vi.mock('./waha-session', () => ({
  readWahaSession: async () => ({
    status: 'WORKING',
    encryptedApiKey: 'fixture',
    perMinute: 5,
    perDay: 20,
  }),
}));
vi.mock('./inbound', () => ({ findCustomerByWhatsApp: async () => customer }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: (_org: string, fn: (db: unknown) => unknown) => fn(db),
  withPlatformDb: (fn: (db: unknown) => unknown) => fn(db),
}));

const db = {
  medicine: { findMany: async () => [] },
  medicineAlias: { findMany: async () => [] },
  ingredient: { findMany: async () => [] },
  organization: {
    findMany: vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ id: 'org' }]),
    findUnique: async () => ({ status: 'ACTIVE', vertical: 'PHARMACY', timezone: 'UTC' }),
  },
  pharmacyMessageLog: {
    update: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn(),
    findFirst: async () => ({ id: 'inbound' }),
  },
  pharmacyCustomer: { findFirst: async () => customer, findUnique: async () => customer },
  pharmacyBranch: { findFirst: async () => ({ id: 'branch' }) },
  pharmacyHostedReceipt: { findFirst: vi.fn() },
  $executeRaw: async (sql: TemplateStringsArray) => (sql[0].includes('WITH expired') ? 0 : 1),
  $queryRaw: vi.fn(),
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('rechecks receipt eligibility and the ten-minute deadline for each leased delivery', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  const createdAt = new Date('2026-12-01T09:00:00Z');
  const start = new Date('2026-12-01T09:09:58Z');
  const second = new Date('2026-12-01T09:09:59Z');
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  const send = vi.spyOn(WahaClient.prototype, 'send').mockImplementation(async () => {
    vi.setSystemTime(second);
    return { providerMessageId: 'fixture', acceptedByProvider: true };
  });
  const receipts = ['first', 'second'].map((id) => ({
    id,
    kind: 'RECEIPT_LINK',
    branchId: 'branch',
    customerId: customer.id,
    dedupeKey: id,
    encryptedDeferredPayload: JSON.stringify({
      to: customer.patient.phone,
      purpose: 'receiptLink',
      content: { text: 'https://example.test/receipt/' + 'a'.repeat(32) },
    }),
  }));
  db.$queryRaw.mockImplementation(async (sql: TemplateStringsArray | { sql: string }) => {
    if ('sql' in sql) return [customer]; // Consent locks.
    if (sql[0].includes('SELECT log.id,log.kind')) return receipts.splice(0, 1);
    if (sql[0].includes('SELECT log."createdAt"')) return [{ createdAt }];
    if (sql[0].includes('array_agg')) return [{ minuteSlot: null, daySlot: null, lastCold: null }];
    return [];
  });
  db.pharmacyHostedReceipt.findFirst
    .mockResolvedValueOnce({ id: 'first' })
    .mockImplementationOnce(async () => {
      // The second receipt reaches its deadline while its eligibility is being checked.
      vi.setSystemTime(new Date('2026-12-01T09:10:00Z'));
      return { id: 'second' };
    });

  const summary = await runDeferredSenderJob(['RECEIPT_LINK'], 2);
  expect(send).toHaveBeenCalledTimes(1);
  expect(db.pharmacyHostedReceipt.findFirst.mock.calls.map(([q]) => q.where.expiresAt.gt)).toEqual([
    start,
    second,
  ]);
  expect(db.pharmacyMessageLog.update).toHaveBeenCalledWith({
    where: { id: 'second' },
    data: { status: 'FAILED', error: 'WAHA_RECEIPT_EXPIRED' },
  });
  expect(summary).toMatchObject({ scanned: 2, sent: 1, failed: 1 });
});
