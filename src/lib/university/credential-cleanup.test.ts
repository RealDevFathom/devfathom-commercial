// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ withPlatformDb: vi.fn(), withTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withPlatformDb: mocks.withPlatformDb,
  withTenantDb: mocks.withTenantDb,
}));

import { cleanUniversityPortalCredentials } from './credential-cleanup';

afterEach(() => {
  vi.restoreAllMocks();
  mocks.withPlatformDb.mockReset();
  mocks.withTenantDb.mockReset();
});

describe('university portal credential cleanup pass', () => {
  it('logs a failing tenant without its error message and still cleans the next tenant', async () => {
    const secret = 'token_hash=0123456789abcdef applicant@example.test';
    const db = {
      $queryRaw: vi.fn(async () => [{ acquired: true }]),
      $executeRaw: vi.fn(async () => 2),
    };
    mocks.withPlatformDb.mockImplementation(async (fn) =>
      fn({ $queryRaw: vi.fn(async () => [{ id: 'org-a' }, { id: 'org-b' }]) })
    );
    mocks.withTenantDb.mockImplementation(async (org: string, fn) => {
      if (org === 'org-a') throw Object.assign(new Error(secret), { code: 'P2010' });
      return fn(db);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(cleanUniversityPortalCredentials()).resolves.toEqual({ tenants: 2, failed: 1 });

    expect(mocks.withTenantDb.mock.calls.map(([org]) => org)).toEqual(['org-a', 'org-b']);
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('[university-credential-cleanup] tenant cleanup failed', {
      organizationId: 'org-a',
      error: 'P2010',
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('token_hash');
    expect(JSON.stringify(error.mock.calls)).not.toContain('applicant@example.test');
  });
});
