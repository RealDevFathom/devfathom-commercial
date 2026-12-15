import { afterEach, expect, it, vi } from 'vitest';
import { verticalForModuleKey } from '@/lib/module-catalog';
import { POST } from '@/app/api/cron/outbound-effects/route';
const patch = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const update = vi.fn().mockResolvedValue({});
const db = {
  $queryRaw: vi
    .fn()
    .mockResolvedValueOnce([{ held: true }])
    .mockResolvedValueOnce([
      {
        id: 'update-b',
        passId: 'pass-b',
        serialNumber: 'serial-b',
        platform: 'GOOGLE',
        balance: 12,
        attempts: 1,
        reason: 'LEDGER',
      },
    ]),
  $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  walletPassUpdate: { update },
  walletPass: { update: vi.fn().mockResolvedValue({}) },
};
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withPlatformDb: (callback: (db: unknown) => unknown) =>
    callback({ $queryRaw: async () => [{ organizationId: 'A' }, { organizationId: 'B' }] }),
  withTenantDb: async (id: string, run: (tx: typeof db) => unknown) => {
    if (id === 'A') throw new Error('synthetic private exception');
    return run(db);
  },
  createTenantDb: () => db,
}));
vi.mock('./modes', () => ({ walletRuntime: () => ({ mode: 'DEMO', google: {} }) }));
vi.mock('./google', () => ({
  createGoogleWalletClient: () => ({ patchLoyaltyObjectBalance: patch }),
}));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: async () => ({
    vertical: verticalForModuleKey('restaurant-loyalty')!,
  }),
  hasModule: () => true,
}));
vi.mock('@/lib/side-effects/drain', () => ({
  drainDueOrganizations: async () => ({ organizations: 2 }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it('delivers and acknowledges the second business in the same cron run when the first throws', async () => {
  vi.stubEnv('CRON_SECRET', 'synthetic');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await POST(
    new Request('https://fixture.test/api/cron/outbound-effects', {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic' },
    })
  );
  expect(patch).toHaveBeenCalledExactlyOnceWith({ serialNumber: 'serial-b', balance: 12 });
  expect(update).toHaveBeenCalledExactlyOnceWith({
    where: { id: 'update-b' },
    data: { status: 'SENT', lastError: null },
  });
  expect(await response.json()).toEqual({ organizations: 2, wallet: 'partial' });
  expect(log.mock.calls).toEqual([['Business wallet drain failed.']]);
});
