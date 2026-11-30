import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/wallet/logo/[suffix]/route';
import { POST } from '@/app/api/wallet/enroll/verify/route';
import { walletCardsRouter } from '@/server/routers/wallet-cards';
import type { TRPCContext } from '@/server/trpc';
import { issueVerifiedWallet } from './issue';
import { walletRuntime } from './modes';
const org = { id: 'shop', slug: 'shop', vertical: 'PHARMACY', status: 'ACTIVE' };
const suffix = 'wgc_' + '0'.repeat(26);
const design = {
  enabled: true,
  programDisplayName: 'Rewards',
  googleClassSuffix: suffix,
  logoFileId: 'missing.png',
  logoPng: null,
};
const card = {
  alias: 'DFLCABCDEFGHIJKLMNOPQRSTUVWXYZ',
  balance: 7,
  phoneJoin: true,
  passes: [
    { platform: 'APPLE' as const, serialNumber: 'wps_' + '1'.repeat(26) },
    { platform: 'GOOGLE' as const, serialNumber: 'wps_' + '2'.repeat(26) },
  ],
};
const db = {
  uploadedFile: { findFirst: async () => ({ name: 'missing.png' }) },
  organization: { findUnique: async () => org },
  walletTenantConfig: { findFirst: async () => design, findUnique: async () => design },
  walletPass: {
    count: async () => 2,
    updateMany: async () => ({ count: 1 }),
    findMany: async () => card.passes.map((p) => ({ ...p, status: 'ACTIVE' })),
  },
  pharmacyBranch: { findMany: async () => [] },
  user: { findUnique: async () => ({ organizationRole: null, permissionOverrides: [] }) },
};
vi.mock('@/lib/storage', () => ({
  getUpload: vi.fn(async () => {
    throw new Error('synthetic private storage error');
  }),
}));
vi.mock('./modes', () => ({ walletRuntime: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: async (_id: string, run: (tx: typeof db) => unknown) => run(db),
}));
vi.mock('@/lib/tenancy/host', async (orig) => ({
  ...(await orig<typeof import('@/lib/tenancy/host')>()),
  resolveOrganizationForRequest: async () => org,
}));
vi.mock('@/lib/entitlements', async (orig) => ({
  ...(await orig<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async () => ({ enabledModules: ['pharmacy-crm'] }),
}));
vi.mock('@/lib/restaurant/wallet/enrollment', () => ({ verifyEnrollment: async () => card }));
vi.mock('@/lib/restaurant/wallet/enrollment-rate-limit', () => ({
  admitWalletEnrollment: async () => ({ ok: true }),
  admitWalletOtpAttempt: async () => ({ ok: true }),
}));
vi.mock('@/server/audit', () => ({ isAuditExcludedPath: () => true, recordTrpcAudit: vi.fn() }));
beforeEach(() => {
  vi.mocked(walletRuntime).mockReturnValue({ mode: 'TEST' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  try {
    expect(vi.mocked(console.warn).mock.calls).toEqual([['Wallet logo unavailable.']]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
it('loads owner settings without the missing logo', async () => {
  const caller = walletCardsRouter.createCaller({
    db,
    organization: org,
    session: { user: { id: 'owner', role: 'ADMIN', organizationId: 'shop', status: 'ACTIVE' } },
    support: null,
    entitlements: { organizationId: 'shop', enabledModules: ['pharmacy-crm'] },
    audit: { detail: {} },
    requestMeta: {},
  } as unknown as TRPCContext);
  expect((await caller.settings()).design.logo).toBeNull();
});
it('serves the default PNG for an authorized logo URL', async () => {
  const res = await GET(new Request('https://shop.example.test/api/wallet/logo/' + suffix), {
    params: Promise.resolve({ suffix }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await res.arrayBuffer())).toEqual(await readFile('public/favicon.png'));
});
it('issues a signed Apple pass using the default logo', async () => {
  const bundle = execFileSync(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-x509',
      '-keyout',
      '-',
      '-out',
      '-',
      '-days',
      '1',
      '-subj',
      '/CN=Synthetic Wallet',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const cert = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)![0];
  vi.stubEnv('PLATFORM_BASE_DOMAIN', 'example.test');
  vi.mocked(walletRuntime).mockReturnValue({
    mode: 'LIVE',
    apple: {
      passCertificatePem: cert,
      wwdrCertificatePem: cert,
      passPrivateKeyPem: bundle.match(
        /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/
      )![0],
      teamIdentifier: 'TEST000000',
      passTypeIdentifier: 'pass.test.synthetic',
    },
  });
  const files = await issueVerifiedWallet(org.id, card);
  const archive = Buffer.from(files.appleArchive!, 'base64');
  // The archive writer stores PNG members without compression.
  expect(
    archive.includes(Buffer.concat([Buffer.from('logo.png'), await readFile('public/favicon.png')]))
  ).toBe(true);
});
it('returns the verified shopper’s card through the phone endpoint', async () => {
  const res = await POST(
    new Request('https://shop.example.test/api/wallet/enroll/verify', {
      method: 'POST',
      body: JSON.stringify({
        token: 'wel_' + '0'.repeat(26),
        attemptId: 'attempt',
        otp: '123456',
        consent: true,
      }),
    })
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    ok: true,
    wallet: { mode: 'TEST', google: { barcode: { value: card.alias } } },
  });
});
