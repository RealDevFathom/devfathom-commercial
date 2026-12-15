import { expect, it, vi } from 'vitest';
import { isLiveOrganizationOwner } from '../owner-data-export';
import { manageWaha } from './waha-admin';
import type { TRPCContext } from '@/server/trpc';
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/server/audit', () => ({ recordAudit: audit }));
vi.mock('@/lib/pharmacy/owner-data-export', () => ({
  isLiveOrganizationOwner: vi.fn(async () => false),
}));
let inTenantTransaction = false;
let observedTransaction = false;
const row = {
  sessionName: 'session-fixture',
  encryptedApiKey: 'synthetic',
  status: 'WORKING',
  statusAt: null,
  restrictionCode: null as number | null,
  restrictionAt: null,
  perMinute: 1,
  perDay: 200,
  portalCodes: false,
};
vi.mock('./waha-session', async (original) => ({
  ...(await original<typeof import('./waha-session')>()),
  readWahaSession: async () => ({ ...row }),
}));
vi.mock('@/lib/secret-crypto', () => ({ decryptSecret: () => 'synthetic' }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: async (_id: string, fn: (db: unknown) => Promise<unknown>) => {
    inTenantTransaction = true;
    try {
      return await fn({
        $queryRaw: async () => [],
        $executeRaw: async (sql: TemplateStringsArray) => {
          if (sql.join('').includes('"restrictionCode"=NULL')) row.restrictionCode = null;
          return 1;
        },
      });
    } finally {
      inTenantTransaction = false;
    }
  },
}));
it('refuses a non-owner before reading credentials or contacting WAHA and audits the denial', async () => {
  const ctx = {
    organization: { id: 'business-a', vertical: 'PHARMACY', status: 'ACTIVE' },
    session: { user: { id: 'user-a', organizationId: 'business-a' } },
    entitlements: { organizationId: 'business-a', enabledModules: ['pharmacy-core'] },
    db: {},
    requestMeta: {},
  } as unknown as TRPCContext;
  expect((await manageWaha(ctx, { action: 'refresh' })).access).toBe(false);
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }), ctx.db);
});

it('waits for the tenant transaction to commit before refreshing upstream', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  vi.stubEnv('PHARMACY_WAHA_BASE_URL', 'http://127.0.0.1:1');
  vi.mocked(isLiveOrganizationOwner).mockResolvedValueOnce(true);
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    observedTransaction = inTenantTransaction;
    return Response.json({ name: 'session-fixture', status: 'WORKING' });
  });
  try {
    const ctx = {
      organization: { id: 'business-a', vertical: 'PHARMACY', status: 'ACTIVE' },
      session: { user: { id: 'user-a', organizationId: 'business-a' } },
      entitlements: { organizationId: 'business-a', enabledModules: ['pharmacy-core'] },
      db: {},
      requestMeta: {},
    } as unknown as TRPCContext;
    expect((await manageWaha(ctx, { action: 'refresh' })).status).toBe('WORKING');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(observedTransaction).toBe(false);
  } finally {
    transport.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('requires owner acknowledgement and audits a support-session refusal before calling WAHA', async () => {
  vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
  vi.stubEnv('PHARMACY_WAHA_BASE_URL', 'http://127.0.0.1:1');
  const transport = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ name: 'session-fixture', status: 'WORKING' }));
  const ctx = {
    organization: { id: 'business-a', vertical: 'PHARMACY', status: 'ACTIVE' },
    session: { user: { id: 'user-a', organizationId: 'business-a' } },
    entitlements: { organizationId: 'business-a', enabledModules: ['pharmacy-core'] },
    db: {},
    requestMeta: {},
  } as unknown as TRPCContext;
  const resume = { action: 'resume', acknowledged: true, restriction: 475 } as const;
  try {
    const supported: TRPCContext = {
      ...ctx,
      support: {
        supportSessionId: 'support-a',
        platformUserId: 'ops-a',
        organizationId: 'business-a',
        tenantUserId: 'user-a',
        tenantUserRole: 'ADMIN',
        expiresAt: new Date(),
        reason: 'Synthetic support',
      },
    };
    expect((await manageWaha(supported, resume)).access).toBe(false);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        action: 'pharmacy.whatsapp.resume',
        metadata: expect.objectContaining({ supportSessionRefused: true }),
      }),
      ctx.db
    );
    vi.mocked(isLiveOrganizationOwner).mockResolvedValueOnce(true);
    expect(
      (await manageWaha(ctx, { ...resume, acknowledged: false } as unknown as typeof resume)).notice
    ).toBe('WAHA is unavailable for this workspace.');
    expect(transport).not.toHaveBeenCalled();
    vi.mocked(isLiveOrganizationOwner).mockResolvedValueOnce(true);
    row.restrictionCode = 475;
    expect((await manageWaha(ctx, resume)).paused).toBe(false);
    expect(transport).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'pharmacy.whatsapp.resume',
        metadata: expect.objectContaining({ phase: 'completed' }),
      }),
      ctx.db
    );
  } finally {
    row.restrictionCode = null;
    transport.mockRestore();
    vi.unstubAllEnvs();
  }
});
