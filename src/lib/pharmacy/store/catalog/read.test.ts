import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '@/server/trpc';
import { TENANT_HOST_HEADER } from '@/lib/tenancy/host';
import { storeAddress } from './address';
import { previewCatalogue, publicCatalogue } from './read';

const mocks = vi.hoisted(() => ({
  resolveHost: vi.fn(),
  rateLimit: vi.fn(),
  entitlements: vi.fn(),
  createTenant: vi.fn(),
  withTenant: vi.fn(),
  packs: vi.fn(),
  isOwner: vi.fn(),
}));
vi.mock('@/lib/tenancy/host', async (original) => ({
  ...(await original<typeof import('@/lib/tenancy/host')>()),
  resolveExplicitOrganizationByHost: mocks.resolveHost,
}));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: mocks.entitlements,
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  createTenantDb: mocks.createTenant,
  withTenantDb: mocks.withTenant,
}));
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => '192.0.2.1', rateLimit: mocks.rateLimit }));
vi.mock('@/lib/pharmacy/branch-admission', () => ({ isBranchOwner: mocks.isOwner }));
vi.mock('./listings', () => ({ listShopPacks: mocks.packs }));

const org = {
  id: 'org1',
  slug: 'north',
  displayName: 'North',
  vertical: 'PHARMACY',
  status: 'ACTIVE',
  currency: 'PKR',
  isDemo: false,
};
const licence = {
  organizationId: org.id,
  vertical: org.vertical,
  enabledModules: ['pharmacy-core', 'pharmacy-counter'],
};
const key = '00000000-0000-4000-8000-000000000001';
const shop = {
  shopKey: key,
  enabled: true,
  revision: 3,
  branchIds: ['main', 'second'],
  hiddenFamilies: ['DEVICE'],
  hiddenMedicineIds: ['hidden'],
};
const main = { id: 'main', name: 'Main' };
const second = { id: 'second', name: 'Second' };
const tenant = { pharmacyShop: { findUnique: vi.fn() } };
const tx = {
  pharmacyShop: { findUnique: vi.fn() },
  pharmacyBranch: { findMany: vi.fn() },
};
function request(host = 'north.example.test') {
  return new Request('https://north.example.test/shop/' + key, {
    headers: { [TENANT_HOST_HEADER]: host },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('PLATFORM_BASE_DOMAIN', 'example.test');
  vi.stubEnv('SHARED_APP_HOSTS', '');
  mocks.rateLimit.mockResolvedValue({ ok: true });
  mocks.resolveHost.mockResolvedValue(org);
  mocks.entitlements.mockResolvedValue(licence);
  mocks.createTenant.mockReturnValue(tenant);
  mocks.withTenant.mockImplementation((_id, run) => run(tx));
  mocks.isOwner.mockResolvedValue(true);
  tenant.pharmacyShop.findUnique.mockResolvedValue({ revision: shop.revision });
  tx.pharmacyShop.findUnique.mockResolvedValue(shop);
  tx.pharmacyBranch.findMany.mockResolvedValue([main, second]);
  mocks.packs.mockResolvedValue({ items: [], hasMore: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('public catalogue', () => {
  it('generates an explicit tenant address and refuses shared or malformed destinations', () => {
    expect(storeAddress(org.slug, key, 'app.example.test')).toBe(
      'https://north.example.test/shop/' + key
    );
    expect(storeAddress(org.slug, key, 'app.localhost:3200')).toBe(
      'http://north.localhost:3200/shop/' + key
    );
    expect(storeAddress('app', key, null)).toBeNull();
    expect(storeAddress(org.slug, 'invalid', null)).toBeNull();
  });

  it.each([
    '',
    'localhost',
    'example.test',
    'admin.example.test',
    'app.example.test',
    'other.test',
    'x.y.example.test',
  ])('does not infer a shop from host %s, a query tenant or a valid URL alone', async (host) => {
    expect(await publicCatalogue(request(host), key, { organizationId: org.id })).toBeNull();
    expect(mocks.resolveHost).not.toHaveBeenCalled();
  });

  it.each([
    { slug: 'other' },
    { status: 'ONBOARDING' },
    { status: 'SUSPENDED' },
    { vertical: 'HOTEL' },
    { isDemo: true },
  ])('refuses a mismatched or unavailable pharmacy %o', async (changes) => {
    mocks.resolveHost.mockResolvedValue({ ...org, ...changes });
    expect(await publicCatalogue(request(), key, {})).toBeNull();
    expect(mocks.createTenant).not.toHaveBeenCalled();
  });

  it('requires an enabled shop on this exact tenant before checking the licence', async () => {
    tenant.pharmacyShop.findUnique.mockResolvedValue(null);
    expect(await publicCatalogue(request(), key, { preview: 'true' })).toBeNull();
    expect(tenant.pharmacyShop.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: org.id, shopKey: key, enabled: true },
      })
    );
    expect(mocks.entitlements).not.toHaveBeenCalled();
  });

  it.each([{ enabledModules: ['pharmacy-core'] }, { organizationId: 'other' }])(
    'refuses an incomplete or foreign licence %o',
    async (changes) => {
      mocks.entitlements.mockResolvedValue({ ...licence, ...changes });
      expect(await publicCatalogue(request(), key, {})).toBeNull();
      expect(mocks.withTenant).not.toHaveBeenCalled();
    }
  );

  it.each([{ enabled: false }, { shopKey: 'different' }])(
    'rechecks publication inside the transaction after an intervening change %o',
    async (changes) => {
      tx.pharmacyShop.findUnique.mockResolvedValue({ ...shop, ...changes });
      expect(await publicCatalogue(request(), key, { pack: 'box' })).toBeNull();
      expect(mocks.packs).not.toHaveBeenCalled();
    }
  );

  it('reads visibility and quotes for the selected branch in one tenant snapshot, ignoring a foreign query tenant', async () => {
    const result = await publicCatalogue(request(), key, {
      organizationId: 'another',
      branch: 'second',
      q: '  sample ',
      page: '2',
      family: 'BIOLOGICAL',
    });
    expect(mocks.resolveHost).toHaveBeenCalledWith('north.example.test');
    expect(mocks.createTenant).toHaveBeenCalledWith(org.id);
    expect(mocks.entitlements).toHaveBeenCalledWith(org.id, tenant);
    expect(mocks.entitlements).toHaveBeenCalledBefore(mocks.withTenant);
    expect(mocks.withTenant).toHaveBeenCalledTimes(1);
    expect(mocks.withTenant).toHaveBeenCalledWith(org.id, expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(tx.pharmacyShop.findUnique).toHaveBeenCalledWith({ where: { organizationId: org.id } });
    expect(tx.pharmacyBranch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: org.id, active: true, id: { in: shop.branchIds } },
      })
    );
    expect(mocks.packs).toHaveBeenCalledWith(
      tx,
      { organizationId: org.id, branchId: 'second' },
      {
        search: 'sample',
        family: 'BIOLOGICAL',
        page: 2,
        hiddenFamilies: ['DEVICE'],
        hiddenMedicineIds: ['hidden'],
      }
    );
    expect(result).toMatchObject({
      basePath: '/shop/' + key,
      preview: false,
      scopeKey: key + ':second:3',
      items: [],
    });
    expect(result?.families.map((entry) => entry.value)).not.toContain('DEVICE');
  });

  it.each([
    { branch: 'foreign' },
    { family: 'DEVICE' },
    { branch: ['main', 'second'] },
    { page: '0' },
    { q: 'x'.repeat(81) },
  ])('never quotes an excluded or invalid selection %o', async (params) => {
    expect(await publicCatalogue(request(), key, params)).toBeNull();
    expect(mocks.packs).not.toHaveBeenCalled();
  });

  it('keeps internal medicine keys out of the public response', async () => {
    mocks.packs.mockResolvedValue({
      items: [{ medicineId: 'internal-id', packLevelId: 'box', productName: 'Sample' }],
      hasMore: false,
    });
    const result = await publicCatalogue(request(), key, {});
    expect(result?.items).toEqual([{ packLevelId: 'box', productName: 'Sample' }]);
  });

  it('applies owner exclusions to a direct pack link and rejects a missing pack', async () => {
    expect(await publicCatalogue(request(), key, { pack: 'box', page: '8' })).toBeNull();
    expect(mocks.packs).toHaveBeenCalledWith(
      tx,
      { organizationId: org.id, branchId: 'main' },
      {
        pack: 'box',
        page: 1,
        hiddenFamilies: ['DEVICE'],
        hiddenMedicineIds: ['hidden'],
      }
    );
  });
});

describe('private preview', () => {
  const ctx = {
    organization: org,
    entitlements: licence,
    session: { user: { id: 'member', organizationId: org.id, status: 'ACTIVE' } },
    db: { $transaction: (run: (db: typeof tx) => Promise<unknown>) => run(tx) },
  } as unknown as TRPCContext;
  it('keeps unselected shops private and defaults only a new single-branch preview', async () => {
    tx.pharmacyShop.findUnique.mockResolvedValue({
      ...shop,
      revision: 0,
      enabled: false,
      branchIds: [],
    });
    expect(await previewCatalogue(ctx, {})).toBeNull();
    tx.pharmacyBranch.findMany.mockResolvedValue([main]);
    expect(await previewCatalogue(ctx, {})).toMatchObject({
      preview: true,
      branchId: 'main',
      basePath: '/pharmacy/settings/online-store/preview',
    });
    expect(await publicCatalogue(request(), key, {})).toBeNull();
    expect(mocks.packs).toHaveBeenCalledTimes(1);
  });

  it('never opens a private preview to a non-owner', async () => {
    mocks.isOwner.mockResolvedValue(false);
    expect(await previewCatalogue(ctx, {})).toBeNull();
    expect(tx.pharmacyShop.findUnique).not.toHaveBeenCalled();
  });
});
