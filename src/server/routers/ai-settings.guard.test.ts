/**
 * The real platformWriteProcedure guard, with the real platform authentication behind
 * it: only the cookie store and the session lookup are faked, so a tenant owner and a
 * SUPPORT platform session are judged by the production guard and capability table.
 */
import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  sessionRow: null as unknown,
  withPlatformDb: vi.fn(),
  findSession: vi.fn(),
  upsert: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'df_platform_session' && mocks.cookie ? { value: mocks.cookie } : undefined,
  }),
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withPlatformDb: mocks.withPlatformDb,
  withTenantDb: vi.fn(),
}));

import { aiSettingsRouter } from './ai-settings';

const TOKEN = 'a'.repeat(48);
const caller = (ctx: Record<string, unknown>) => aiSettingsRouter.createCaller(ctx as never);

function platformSession(role: string) {
  return {
    id: 'session_1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000),
    platformUser: {
      id: 'platform_user_1',
      name: 'Synthetic Operator',
      email: 'operator@example.invalid',
      role,
      active: true,
      mfaEnabledAt: new Date('2026-01-01T00:00:00Z'),
      encryptedTotpSecret: 'ciphertext',
      mfaRequired: true,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cookie = undefined;
  mocks.sessionRow = null;
  mocks.findSession.mockImplementation(async ({ where }: { where: { tokenHash: string } }) =>
    mocks.cookie && where.tokenHash === createHash('sha256').update(mocks.cookie).digest('hex')
      ? mocks.sessionRow
      : null
  );
  mocks.withPlatformDb.mockImplementation(async (run: (db: unknown) => unknown) =>
    run({
      platformSession: { findUnique: mocks.findSession },
      aISetting: { findUnique: vi.fn(), upsert: mocks.upsert },
      platformAuditLog: { create: mocks.audit },
      $executeRawUnsafe: vi.fn(),
      $queryRawUnsafe: vi.fn(),
    })
  );
});

describe('ai-settings mutations through the real platform guard', () => {
  it('refuses a tenant OWNER session (no platform session)', async () => {
    const tenantOwner = { session: { user: { id: 'tenant_owner_1', role: 'OWNER' } } };
    await expect(caller(tenantOwner).setMode({ mode: 'ForceOpenAI' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuses a SUPPORT platform session', async () => {
    mocks.cookie = TOKEN;
    mocks.sessionRow = platformSession('SUPPORT');
    await expect(caller({}).setMode({ mode: 'ForceOpenAI' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.findSession).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
