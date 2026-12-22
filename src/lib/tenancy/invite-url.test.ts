import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tenantInviteOrigin } from './invite-url';
import type { ScopedDb } from './scoped-db';

vi.mock('@/lib/email', async () => ({ appUrl: (await import('../email/theme')).appUrl }));

const findUnique = vi.fn();
const db = { organization: { findUnique } } as unknown as ScopedDb;

function workspace(slug = 'bistro', hosts: string[] = [], deploymentMode = 'SHARED') {
  return { slug, deploymentMode, domains: hosts.map((host) => ({ host })) };
}

beforeEach(() => {
  findUnique.mockReset().mockResolvedValue(workspace());
  vi.stubEnv('PLATFORM_BASE_DOMAIN', 'example.test');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://agency.example.test');
  vi.stubEnv('SHARED_APP_HOSTS', '');
});

afterEach(() => vi.unstubAllEnvs());

describe('tenant invitation origin', () => {
  it('reads only verified APP domains for the authenticated tenant in primary order', async () => {
    findUnique.mockResolvedValueOnce(workspace('bistro', ['primary.custom.test', 'a.custom.test']));
    expect(await tenantInviteOrigin(db, 'bistro-id')).toBe('https://primary.custom.test');
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'bistro-id' },
      select: expect.objectContaining({
        domains: {
          where: { organizationId: 'bistro-id', kind: 'APP', verificationStatus: 'VERIFIED' },
          orderBy: [{ isPrimary: 'desc' }, { host: 'asc' }],
          select: { host: true },
        },
      }),
    });
  });

  it('routes each tenant independently even when the configured app names another tenant', async () => {
    findUnique.mockImplementation(async ({ where }) => workspace(where.id));
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('https://bistro.example.test');
    expect(await tenantInviteOrigin(db, 'cafe')).toBe('https://cafe.example.test');
  });

  it.each([
    'agency.example.test',
    'admin.example.test',
    'www.example.test',
    'tenant.localhost',
    'user@other.test',
    'a.test:8443',
    'x.test/path',
    'x.test?query',
    'x.test#frag',
  ])('skips a misrouted or malformed domain %s', async (host) => {
    findUnique.mockResolvedValueOnce(workspace('bistro', [host, 'safe.custom.test']));
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('https://safe.custom.test');
  });

  it.each([
    ['localhost', 'http://agency.localhost:3100', 'http://bistro.localhost:3100'],
    ['localhost:4321', 'https://unknown.test:4433', 'http://bistro.localhost:4321'],
    ['localhost', 'http://localhost:3000', 'http://bistro.localhost:3000'],
    ['example.test', 'http://localhost:3100', 'https://bistro.example.test'],
  ])('uses the matching development port for %s and %s', async (base, app, expected) => {
    vi.stubEnv('PLATFORM_BASE_DOMAIN', base);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', app);
    expect(await tenantInviteOrigin(db, 'bistro')).toBe(expected);
  });

  it('uses a shared app for a legacy local slug', async () => {
    vi.stubEnv('PLATFORM_BASE_DOMAIN', 'localhost');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3100');
    findUnique.mockResolvedValueOnce(workspace('legacy_slug'));
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('http://app.localhost:3100');
  });

  it('does not treat a shared alias as a tenant slug', async () => {
    vi.stubEnv('SHARED_APP_HOSTS', 'bistro.example.test,desk.test');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://desk.test');
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('https://desk.test');
  });

  it('accepts an explicitly shared origin without a base and refuses a missing workspace', async () => {
    vi.stubEnv('PLATFORM_BASE_DOMAIN', '');
    vi.stubEnv('SHARED_APP_HOSTS', 'desk.test');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://desk.test');
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('https://desk.test');
    findUnique.mockResolvedValueOnce(null);
    expect(await tenantInviteOrigin(db, 'missing')).toBeNull();
  });

  it('requires a trusted destination for a dedicated workspace', async () => {
    findUnique.mockResolvedValueOnce(workspace('bistro', [], 'DEDICATED'));
    expect(await tenantInviteOrigin(db, 'bistro')).toBeNull();
    findUnique.mockResolvedValueOnce(workspace('bistro', ['portal.custom.test'], 'DEDICATED'));
    expect(await tenantInviteOrigin(db, 'bistro')).toBe('https://portal.custom.test');
  });

  it.each(['', 'https://malformed.test', 'bad@host.test'])(
    'refuses an unrelated app with base %s',
    async (base) => {
      vi.stubEnv('PLATFORM_BASE_DOMAIN', base);
      expect(await tenantInviteOrigin(db, 'bistro')).toBeNull();
    }
  );
});
