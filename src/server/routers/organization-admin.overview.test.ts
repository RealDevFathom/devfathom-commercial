import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verticalForModuleKey } from '@/lib/module-catalog';

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  organization: vi.fn(),
  package: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  annotateAudit: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  createTenantDb: vi.fn(() => ({})),
  withPlatformDb: (read: (db: unknown) => unknown) =>
    read({ platformPackage: { findUnique: mocks.package } }),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  assertSeatAvailable: vi.fn(),
  hasModule: (entitlements: { enabledModules: string[] }, key: string) =>
    entitlements.enabledModules.includes(key),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: mocks.annotateAudit,
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/secret-crypto', () => ({ encryptSecret: vi.fn() }));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: vi.fn(async () => true) };
});

import { router, type TRPCContext } from '../trpc';
import { organizationAdminRouter } from './organization-admin';

const app = router({ organizationAdmin: organizationAdminRouter });
const db = {
  organization: { findUnique: mocks.organization },
  organizationScimToken: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  $queryRaw: vi.fn(),
  pharmacyBranch: { findMany: vi.fn(async () => []) },
  organizationDepartment: {
    findFirst: mocks.findFirst,
    create: mocks.create,
    update: mocks.update,
    delete: mocks.remove,
  },
};

function caller(organizationId = 'org_a', modules: string[] = []) {
  return app.createCaller({
    db,
    entitlements: {
      enabledModules: ['admin', ...modules],
      modules: [],
      activeSeats: 1,
      seatLimit: 50,
    },
    session: {
      expires: 'later',
      user: {
        id: 'admin_a',
        organizationId,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
      },
    },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext).organizationAdmin;
}

describe('organization overview assigned package', () => {
  beforeEach(() => vi.clearAllMocks());
  it('reads only the package assigned to the session tenant through the control-plane scope', async () => {
    mocks.organization.mockResolvedValue({
      id: 'org_b',
      packageId: 'pkg_ph',
      emailSettings: null,
      scimTokens: [],
    });
    mocks.package.mockResolvedValue({ name: 'Pharmacy Professional' });
    const result = await caller('org_b').overview();
    expect(mocks.organization).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'org_b' },
        select: expect.objectContaining({ packageId: true }),
      })
    );
    expect(mocks.organization.mock.calls[0][0].select).not.toHaveProperty('package');
    expect(mocks.package).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'pkg_ph' },
      select: { name: true },
    });
    expect(result.organization.package).toEqual({ name: 'Pharmacy Professional' });
  });
  it('keeps unassigned organizations custom without reading the package catalog', async () => {
    mocks.organization.mockResolvedValue({
      id: 'org_a',
      packageId: null,
      emailSettings: null,
      scimTokens: [],
    });
    expect((await caller().overview()).organization.package).toBeNull();
    expect(mocks.package).not.toHaveBeenCalled();
  });
});

describe('independent organization configuration grants', () => {
  const saved = {
    id: 'org_a',
    vertical: verticalForModuleKey('restaurant-core'),
    packageId: null,
    emailSettings: null,
    brand: { logoUrl: 'https://org.example/logo' },
    domains: [{ host: 'org.example' }],
    identityConnections: [{ name: 'Sign in' }],
    scimTokens: [{ id: 'legacy', name: 'Directory', prefix: 'scim_123' }],
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.organization.mockResolvedValue(saved);
  });
  it('omits unlicensed settings, keeping only the details needed to revoke outstanding credentials', async () => {
    const result = await caller().overview();
    expect(mocks.organization.mock.calls[0][0].select).toMatchObject({
      brand: false,
      domains: false,
      identityConnections: false,
      scimTokens: {
        where: { revokedAt: null },
        select: { id: true, name: true, prefix: false, lastUsedAt: false },
      },
    });
    expect(result.organization).toMatchObject({
      brand: null,
      domains: [],
      identityConnections: [],
      scimTokens: [],
      revocableScimTokens: [{ id: 'legacy', name: 'Directory' }],
    });
    expect(db.pharmacyBranch.findMany).not.toHaveBeenCalled();
    db.organizationScimToken.findFirst.mockResolvedValue({ id: 'legacy' });
    db.organizationScimToken.update.mockResolvedValue({
      ...saved.scimTokens[0],
      revokedAt: new Date(),
    });
    expect(await caller().revokeScimToken({ id: 'legacy' })).toEqual({
      id: 'legacy',
      name: 'Directory',
      revokedAt: expect.any(Date),
    });
    expect(db.organizationScimToken.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'legacy', organizationId: 'org_a' },
      })
    );
    expect(db.organizationScimToken.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'legacy' },
        data: { revokedAt: expect.any(Date) },
      })
    );
  });
  it('keeps the installed settings and hides SCIM independently of SSO', async () => {
    const api = caller('org_a', ['branding', 'domains', 'identity']);
    expect((await api.overview()).organization).toMatchObject({
      brand: saved.brand,
      domains: saved.domains,
      identityConnections: saved.identityConnections,
      scimTokens: [],
    });
    await expect(api.createScimToken({ name: 'Directory', expiresAt: null })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      api.scheduleScimRetirement({
        id: 'legacy',
        replacementId: 'next',
        overlapEndsAt: new Date(),
        replacementVerified: true,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.organizationScimToken.create).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
  it('allows SCIM issuance and retirement without SSO while keeping domains and branding locked', async () => {
    const api = caller('org_a', ['scim']);
    expect((await api.overview()).organization).toMatchObject({
      brand: null,
      domains: [],
      identityConnections: [],
      scimTokens: saved.scimTokens,
      revocableScimTokens: [],
    });
    const overlapEndsAt = new Date(Date.now() + 60000);
    const expiresAt = new Date(Date.now() + 120000);
    db.organizationScimToken.create.mockResolvedValue({
      id: 'next',
      name: 'New directory',
      prefix: 'scim_abc',
      expiresAt,
    });
    await expect(api.createScimToken({ name: 'New directory', expiresAt })).resolves.toMatchObject({
      id: 'next',
    });
    db.$queryRaw.mockResolvedValue([
      { id: 'legacy', revokedAt: null, expiresAt: null },
      { id: 'next', revokedAt: null, lastUsedAt: new Date(), expiresAt },
    ]);
    db.organizationScimToken.update.mockResolvedValue({ id: 'legacy', expiresAt: overlapEndsAt });
    await expect(
      api.scheduleScimRetirement({
        id: 'legacy',
        replacementId: 'next',
        overlapEndsAt,
        replacementVerified: true,
      })
    ).resolves.toMatchObject({ id: 'legacy', expiresAt: overlapEndsAt });
    await expect(
      api.addDomain({ host: 'new.example', kind: 'APP', isPrimary: false })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(api.retryDomain({ id: 'org.example' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      api.updateBrand({
        logoUrl: '',
        markUrl: '',
        faviconUrl: '',
        primaryColor: '#000000',
        accentColor: '#ffffff',
        supportEmail: '',
        fromName: null,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
