import { expect, it, vi } from 'vitest';
import { walletCardsRouter } from './wallet-cards';
import type { TRPCContext } from '../trpc';
vi.mock('@/server/audit', () => ({
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));
const save = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallet/design', async (original) => ({
  ...(await original<typeof import('@/lib/wallet/design')>()),
  saveCardDesign: save,
}));
const input = {
  enabled: true,
  programDisplayName: 'Shop',
  foregroundColor: '#aaaaaa',
  backgroundColor: '#000000',
};
function caller(
  {
    actorOrg = 'shop',
    role = 'ADMIN',
    vertical = 'PHARMACY',
    entitlementOrg = 'shop',
    support = false,
  } = {} as {
    actorOrg?: string;
    role?: string;
    vertical?: string;
    entitlementOrg?: string;
    support?: boolean;
  }
) {
  return walletCardsRouter.createCaller({
    organization: { id: 'shop', vertical },
    session: { user: { id: 'fixture', organizationId: actorOrg, role, status: 'ACTIVE' } },
    db: { user: { findUnique: async () => ({ organizationRole: null, permissionOverrides: [] }) } },
    support: support ? { id: 'support' } : null,
    entitlements: { organizationId: entitlementOrg, enabledModules: ['pharmacy-crm'] },
    audit: { detail: {} },
    requestMeta: { ip: null, userAgent: null },
  } as unknown as TRPCContext);
}
it.each([
  { role: 'EMPLOYEE' },
  { vertical: 'SERVICES' },
  { entitlementOrg: 'another-shop' },
  { actorOrg: 'another-shop' },
])('refuses unauthorized design writes %j', async (ctx) => {
  await expect(caller(ctx).save(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(save).not.toHaveBeenCalled();
});
it.each([input, { ...input, enabled: false }, { ...input, programDisplayName: 'Replacement' }])(
  'refuses support-session design writes %j',
  async (edit) => {
    await expect(caller({ support: true }).save(edit)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(save).not.toHaveBeenCalled();
  }
);
it('allows the entitled tenant admin to save', async () => {
  await caller().save(input);
  expect(save).toHaveBeenCalledWith('shop', 'fixture', input);
});
