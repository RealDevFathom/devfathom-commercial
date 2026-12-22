import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateDeviceSecret } from './devices';
import { generateTerminalSessionToken } from './terminal-session';

/**
 * Transport behaviour of `withDeviceAuth` / `withTerminalAuth` against an
 * in-memory store. The tenancy scopes and the rate limiter are mocked so the
 * wrapper's control flow — flood control, device discovery, C5 revalidation and
 * error mapping — is exercised without a live database. The security decision
 * itself (`evaluateTerminalSession`) is unit-tested purely in
 * `terminal-session.test.ts`; here we prove the wrapper wires it in and maps its
 * verdicts to the right HTTP status.
 */

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  store: { devices: [] as Row[], sessions: [] as Row[], orgs: [] as Row[], branches: [] as Row[] },
  rate: { ok: true },
  // WHA-138 Lane A: the EFFECTIVE entitlement snapshot the wrapper resolves per
  // request. Enabled by default so the pre-existing transport cases stay valid;
  // the entitlement cases below flip it off.
  entitlements: { enabled: ['restaurant-pos'] as string[] },
  resolveTenantActor: vi.fn(),
  findDemoStaff: vi.fn(),
  claim: vi.fn(),
  acknowledge: vi.fn(),
}));

function findBy(rows: Row[], where: Record<string, unknown>): Row | null {
  return (
    rows.find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null
  );
}

vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: async (organizationId: string) => ({
    organizationId,
    enabledModules: h.entitlements.enabled,
  }),
  hasModule: (view: { enabledModules: string[] }, key: string) => view.enabledModules.includes(key),
}));

vi.mock('@/lib/rate-limit', () => ({
  clientIp: () => '203.0.113.5',
  rateLimit: () =>
    h.rate.ok
      ? { ok: true, retryAfter: 0, remaining: 1 }
      : { ok: false, retryAfter: 30, remaining: 0 },
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: h.resolveTenantActor,
}));

vi.mock('@/lib/tenancy/scoped-db', () => {
  const db = {
    restaurantStaffProfile: { findMany: h.findDemoStaff },
    restaurantRegisteredDevice: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        findBy(h.store.devices, where),
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        const row = findBy(h.store.devices, where);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    $queryRaw: async (_query: TemplateStringsArray, tokenHash: string, deviceId: string) =>
      h.store.sessions.filter((row) => row.tokenHash === tokenHash && row.deviceId === deviceId),
    restaurantTerminalSession: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        findBy(h.store.sessions, where),
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        const row = findBy(h.store.sessions, where);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    organization: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        findBy(h.store.orgs, where),
    },
    restaurantBranch: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        findBy(h.store.branches, where),
    },
  };
  return {
    withPlatformDb: (fn: (d: unknown) => unknown) => fn(db),
    withTenantDb: (_orgId: string, fn: (d: unknown) => unknown) => fn(db),
  };
});

vi.mock('@/server/trpc', () => ({ createTRPCContext: vi.fn() }));
vi.mock('@/lib/restaurant/printing/service', () => ({
  claimNextPrintJob: h.claim,
  acknowledgePrintJob: h.acknowledge,
}));

import { GET, POST } from '@/app/api/restaurant/print-bridge/route';
import { withDeviceAuth, withTerminalAuth } from './terminal-auth';

const ORG = 'org_restaurant_test';

let deviceSecret: string;
let sessionToken: string;

function seedDevice(overrides: Row = {}): void {
  h.store.orgs.push({ id: ORG, status: 'ACTIVE', isDemo: false });
  const gen = generateDeviceSecret();
  deviceSecret = gen.secret;
  h.store.devices.push({
    id: 'dev_1',
    name: 'Demo POS S1 Main',
    kind: 'POS',
    organizationId: ORG,
    branchId: 'branch_1',
    deviceSecretHash: gen.secretHash,
    status: 'ACTIVE',
    revokedAt: null,
    lastSeenAt: null,
    ...overrides,
  });
  h.store.branches.push({ id: 'branch_1', organizationId: ORG, active: true });
}

function seedSession(overrides: Row = {}): void {
  const gen = generateTerminalSessionToken();
  sessionToken = gen.token;
  h.store.sessions.push({
    id: 'sess_1',
    organizationId: ORG,
    deviceId: 'dev_1',
    activeStaffProfileId: null,
    tokenHash: gen.tokenHash,
    endedAt: null,
    lastActivityAt: new Date(),
    ...overrides,
  });
}

function req(headers: Record<string, string> = {}): Request {
  return new Request('https://tenant.test/api/restaurant/terminal', { method: 'POST', headers });
}

beforeEach(() => {
  h.findDemoStaff.mockReset().mockResolvedValue([{ id: 'staff_1' }]);
  h.claim.mockReset().mockResolvedValue(null);
  h.acknowledge.mockReset().mockResolvedValue({ acknowledged: true, replayed: false });
  h.store.devices = [];
  h.store.sessions = [];
  h.store.orgs = [];
  h.store.branches = [];
  h.rate.ok = true;
  h.entitlements.enabled = ['restaurant-pos'];
  h.resolveTenantActor.mockReset();
  h.resolveTenantActor.mockResolvedValue(null);
});

describe('print bridge device kind boundary', () => {
  it.each(['POS', 'KDS'])('retains default device access for %s', async (kind) => {
    seedDevice({ kind });
    const handler = vi.fn(() => new Response('ok'));
    expect(
      (await withDeviceAuth(handler)(req({ authorization: `Bearer ${deviceSecret}` }))).status
    ).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });
  it('denies bridge terminal commands before check-in or handler', async () => {
    seedDevice({ kind: 'PRINT_BRIDGE' });
    const handler = vi.fn(() => new Response('ok'));
    expect(
      (await withDeviceAuth(handler)(req({ authorization: `Bearer ${deviceSecret}` }))).status
    ).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(h.store.devices[0].lastSeenAt).toBeNull();
  });
  it('denies a bridge even with an otherwise live terminal session', async () => {
    seedDevice({ kind: 'PRINT_BRIDGE' });
    seedSession();
    const handler = vi.fn(() => new Response('ok'));
    expect(
      (
        await withTerminalAuth(handler)(
          req({ authorization: `Bearer ${deviceSecret}`, 'x-terminal-session': sessionToken })
        )
      ).status
    ).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(h.store.devices[0].lastSeenAt).toBeNull();
  });
});

describe('restaurant print queue transport', () => {
  const ack = { jobId: 'job', claimToken: 'a'.repeat(64), status: 'PRINTED' };
  function bridgeRequest(method: 'GET' | 'POST') {
    return new Request('https://tenant.test/api/restaurant/print-bridge?wait=0', {
      method,
      headers: { authorization: 'Bearer ' + deviceSecret },
      body: method === 'POST' ? JSON.stringify(ack) : undefined,
    });
  }

  it.each(['POS', 'KDS'])('rejects %s before queue reads or acknowledgements', async (kind) => {
    seedDevice({ kind });
    const claim = await GET(bridgeRequest('GET'));
    const acknowledgement = await POST(bridgeRequest('POST'));
    expect([claim.status, acknowledgement.status]).toEqual([403, 403]);
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.acknowledge).not.toHaveBeenCalled();
    expect(h.store.devices[0].lastSeenAt).toBeNull();
  });

  it('uses the active bridge and its branch for both operations', async () => {
    seedDevice({ kind: 'PRINT_BRIDGE' });
    expect((await GET(bridgeRequest('GET'))).status).toBe(204);
    expect(h.claim).toHaveBeenCalledWith(expect.anything(), 'branch_1', 'dev_1');
    expect((await POST(bridgeRequest('POST'))).status).toBe(200);
    expect(h.acknowledge).toHaveBeenCalledWith(expect.anything(), {
      ...ack,
      branchId: 'branch_1',
      deviceId: 'dev_1',
    });
  });

  it.each(['revoked', 'inactive branch', 'disabled module'])(
    'denies a bridge with %s',
    async (reason) => {
      seedDevice({ kind: 'PRINT_BRIDGE' });
      if (reason === 'revoked') h.store.devices[0].revokedAt = new Date();
      if (reason === 'inactive branch') h.store.branches[0].active = false;
      if (reason === 'disabled module') h.entitlements.enabled = [];
      const claim = await GET(bridgeRequest('GET'));
      const acknowledgement = await POST(bridgeRequest('POST'));
      expect([claim.status, acknowledgement.status]).toEqual([403, 403]);
      expect(h.claim).not.toHaveBeenCalled();
      expect(h.acknowledge).not.toHaveBeenCalled();
    }
  );
});
