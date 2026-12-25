// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { readStoreSession, startStoreOtp, verifyStoreOtp } from './index';

vi.mock('@/lib/tenancy/scoped-db', () => ({}));

const scope = { organizationId: 'tenant', branchId: 'branch' };
const phone = '+1 (202) 555-0101';

function fixture() {
  const upsert = vi.fn();
  const db = {
    $queryRaw: async () => [{ name: 'Synthetic' }],
    $executeRaw: vi.fn(),
    pharmacyStoreOtp: { findUnique: async () => null, upsert },
  } as unknown as ScopedDb;
  return { db, upsert };
}

describe('shop phone sign-in delivery', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ messages: [{ id: 'fake' }] }))
    );
    vi.stubEnv('AUTH_SECRET', randomUUID());
    vi.stubEnv('RATE_LIMIT_STORE', 'memory');
    vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'meta');
    vi.stubEnv('PHARMACY_WHATSAPP_LIVE_SEND', 'approved');
    vi.stubEnv('PHARMACY_WHATSAPP_ORGANIZATION_ID', scope.organizationId);
    vi.stubEnv('PHARMACY_WHATSAPP_TEMPLATE_PORTAL_SIGN_IN_CODE', 'synthetic_code');
    vi.stubEnv('PHARMACY_WHATSAPP_PHONE_NUMBER_ID', 'synthetic');
    vi.stubEnv('PHARMACY_WHATSAPP_ACCESS_TOKEN', 'synthetic');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['PHARMACY_WHATSAPP_PROVIDER', 'mock'],
    ['PHARMACY_WHATSAPP_PROVIDER', 'waha'],
    ['PHARMACY_WHATSAPP_LIVE_SEND', ''],
    ['PHARMACY_WHATSAPP_ORGANIZATION_ID', 'other'],
    ['PHARMACY_WHATSAPP_TEMPLATE_PORTAL_SIGN_IN_CODE', ''],
  ])('fails closed with %s = %s', async (name, value) => {
    vi.stubEnv(name, value);
    const { db, upsert } = fixture();
    expect(await startStoreOtp(db, scope, phone)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('only sends the authentication template and shares a send limit across branches and formatting', async () => {
    const { db, upsert } = fixture();
    for (let i = 0; i < 5; i++) expect(await startStoreOtp(db, scope, phone)).toBe(true);
    expect(await startStoreOtp(db, { ...scope, branchId: 'other' }, '0012025550101')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(upsert).toHaveBeenCalledTimes(5);
    const payload = JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body));
    expect(payload).toMatchObject({
      to: '12025550101',
      type: 'template',
      template: { name: 'synthetic_code' },
    });
    const code = payload.template.components[0].parameters[0].text;
    expect(code).toMatch(/^\d{6}$/);
    const stored = upsert.mock.calls[0]![0].create;
    expect(stored.phoneHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.otpHash).toMatch(/^[a-f0-9]{32}\.[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(payload.to);
  });

  it('does not expose provider diagnostics or issue credentials after a delivery failure', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('synthetic private provider response'));
    const { db, upsert } = fixture();
    expect(await startStoreOtp(db, scope, phone)).toBe(false);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects malformed requests and private portal tokens before querying identity', async () => {
    const db = {} as ScopedDb;
    expect(await startStoreOtp(db, scope, 'abc' + phone)).toBe(false);
    expect(
      await verifyStoreOtp(db, scope, { phone, otp: '01234', displayName: 'Test' })
    ).toBeNull();
    expect(await verifyStoreOtp(db, scope, { phone, otp: '012345', displayName: ' ' })).toBeNull();
    expect(await readStoreSession(db, scope, 'pcs_' + 'a'.repeat(43))).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
