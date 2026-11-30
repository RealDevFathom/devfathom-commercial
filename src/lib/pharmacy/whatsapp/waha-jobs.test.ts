// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { runSenderJob } from './waha-jobs';
const session = vi.hoisted(() => ({ issued: true, disconnected: new Set<string>() }));
vi.mock('./waha-session', () => ({
  readWahaSession: async (_db: unknown, org: string) =>
    session.disconnected.has(org) ? null : { status: 'WORKING', encryptedApiKey: 'fixture' },
}));
vi.mock('@/lib/secret-crypto', () => ({
  decryptSecret: () => (session.issued ? 'fixture' : 'unissued:fixture'),
}));

vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: (_id: string, fn: (db: unknown) => unknown) => fn({}),
  withPlatformDb: (fn: (db: unknown) => unknown) =>
    fn({
      organization: {
        findMany: async () => [{ id: 'business-a' }, { id: 'business-b' }, { id: 'business-c' }],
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
