// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { runSenderJob } from './waha-jobs';
const session = vi.hoisted(() => ({
  issued: true,
  disconnected: new Set<string>(),
  reads: vi.fn(),
  organizations: vi.fn(),
}));
vi.mock('./waha-session', () => ({
  readWahaSession: async (_db: unknown, org: string) => {
    session.reads(org);
    return session.disconnected.has(org) ? null : { status: 'WORKING', encryptedApiKey: 'fixture' };
  },
}));
vi.mock('@/lib/secret-crypto', () => ({
  decryptSecret: () => (session.issued ? 'fixture' : 'unissued:fixture'),
}));

vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: (_id: string, fn: (db: unknown) => unknown) => fn({}),
  withPlatformDb: (fn: (db: unknown) => unknown) =>
    fn({
      organization: {
        findMany: async (query: { where: { pharmacyMessageLogs?: unknown } }) => {
          session.organizations(query);
          return query.where.pharmacyMessageLogs
            ? [{ id: 'business-a' }, { id: 'business-b' }]
            : [{ id: 'business-a' }, { id: 'business-b' }, { id: 'business-c' }];
        },
      },
    }),
}));
afterEach(() => vi.unstubAllEnvs());
it('preserves the scheduler summary and the invocation limit across businesses', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  const limits: number[] = [];
  const result = await runSenderJob(3, async ({ limit, config }) => {
    if (!config?.organizationId) throw new Error('missing tenant');
    limits.push(limit);
    const scanned = Math.min(2, limit);
    return {
      configured: true,
      scanned,
      sent: scanned,
      configurationErrors: ['synthetic'],
      sms: { prepared: 1 },
    };
  });
  expect(result).toEqual({
    configured: true,
    scanned: 3,
    sent: 3,
    configurationErrors: ['synthetic'],
    sms: { prepared: 2 },
  });
  expect(limits).toEqual([3, 1]);
});

it('only invokes the scheduler for businesses with an issued connected session', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  session.disconnected.add('business-a');
  try {
    const job = vi.fn(async () => ({ configured: true, scanned: 1 }));
    await runSenderJob(1, job);
    expect(job).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        config: expect.objectContaining({ organizationId: 'business-b' }),
      })
    );
  } finally {
    session.disconnected.clear();
  }
});

it('checks only due businesses and never invokes the deferred worker for a disconnected one', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  session.reads.mockClear();
  session.organizations.mockClear();
  session.disconnected.add('business-a');
  try {
    const job = vi.fn(async () => ({ scanned: 1 }));
    const now = new Date('2026-11-30T09:00:00Z');
    await runSenderJob(2, job, { deferredDue: { kinds: ['REFILL_REMINDER'], now } });
    expect(session.organizations).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          pharmacyMessageLogs: {
            some: expect.objectContaining({
              status: 'DEFERRED',
              kind: { in: ['REFILL_REMINDER'] },
              OR: expect.arrayContaining([{ earliestSendAt: { lte: now } }]),
            }),
          },
        }),
      })
    );
    expect(session.reads.mock.calls.flat()).toEqual(['business-a', 'business-b']);
    expect(job).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        config: expect.objectContaining({ organizationId: 'business-b' }),
      })
    );
  } finally {
    session.disconnected.clear();
  }
});
it('filters regular job discovery by connected status before opening tenant transactions', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  session.organizations.mockClear();
  await runSenderJob(1, async () => ({ scanned: 1 }));
  expect(session.organizations).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ pharmacyWahaConnected: true }),
      select: { id: true },
    })
  );
});
