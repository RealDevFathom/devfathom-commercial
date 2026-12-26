// @vitest-environment node
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkoutSchema } from './quote';
import { storeCheckout, storeSession } from './http';
import { TENANT_HOST_HEADER } from '@/lib/tenancy/host';

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  session: vi.fn(),
  submit: vi.fn(),
  lock: vi.fn(),
  rate: vi.fn(),
  verify: vi.fn(),
}));
vi.mock('../catalog/read', () => ({ resolvePublicShop: mocks.resolve }));
vi.mock('../identity', () => ({
  readStoreSession: mocks.session,
  verifyStoreOtp: mocks.verify,
  signOutStore: vi.fn(),
}));
vi.mock('./orders', () => ({ submitOrder: mocks.submit }));
vi.mock('./quote', async (original) => ({
  ...(await original<typeof import('./quote')>()),
  lockShop: mocks.lock,
}));
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => '192.0.2.1', rateLimit: mocks.rate }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: (_id: string, run: (db: unknown) => unknown) => run({}),
}));

const address = { shopKey: randomUUID(), branchId: 'main' };
const line = { packLevelId: 'strip1', quantity: 1, unitsPerPack: 10, unitPriceMinor: 500 };
const input = {
  ...address,
  revision: 1,
  clientRequestKey: randomUUID(),
  fulfillment: 'COLLECT',
  lines: [line],
};
const origin = 'https://branch.example.test';
function request(headers: Record<string, string> = {}, body?: string) {
  const path = body ? 'session' : 'checkout?' + new URLSearchParams(address);
  return new Request(origin + '/api/pharmacy/shop/' + path, {
    method: 'POST',
    headers: {
      host: 'branch.example.test',
      [TENANT_HOST_HEADER]: 'branch.example.test',
      origin,
      cookie: 'df_pharmacy_shop=example',
      'content-type': 'application/json',
      ...headers,
    },
    body,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolve.mockResolvedValue({ id: 'tenant' });
  mocks.rate.mockResolvedValue({ ok: true });
  mocks.session.mockResolvedValue({ customerId: 'customer' });
  mocks.submit.mockResolvedValue({ id: 'order' });
});

describe('shop checkout HTTP boundaries', () => {
  const invalidHeaders: Record<string, string>[] = [
    { origin: 'https://other.example.test' },
    { origin: 'null' },
    { origin: '' },
    { [TENANT_HOST_HEADER]: 'other.example.test' },
  ];
  it.each(invalidHeaders)(
    'refuses cross-origin and tenant confusion before uploads %o',
    async (headers) => {
      const read = vi.fn();
      expect((await storeCheckout(request(headers), read)).status).toBe(403);
      expect((await storeSession(request(headers, '{}'))).status).toBe(403);
      expect(mocks.resolve).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  );
  it('does not read uploads for a missing session, private store, expired sign-in or rate refusal', async () => {
    const read = vi.fn();
    expect(
      (await storeCheckout(request({ cookie: 'df_pharmacy_portal=staff' }), read)).status
    ).toBe(401);
    mocks.resolve.mockResolvedValueOnce(null);
    expect((await storeCheckout(request(), read)).status).toBe(404);
    mocks.session.mockResolvedValueOnce(null);
    expect((await storeCheckout(request(), read)).status).toBe(401);
    mocks.rate.mockResolvedValueOnce({ ok: false });
    expect((await storeCheckout(request(), read)).status).toBe(429);
    expect(read).not.toHaveBeenCalled();
  });
  it('binds both branch and shop to the authorized upload, refusing multiple parts', async () => {
    const form = new FormData();
    const read = vi.fn().mockResolvedValue(form);
    form.set('order', JSON.stringify({ ...input, branchId: 'other' }));
    expect((await storeCheckout(request(), read)).status).toBe(400);
    form.set('order', JSON.stringify({ ...input, shopKey: randomUUID() }));
    expect((await storeCheckout(request(), read)).status).toBe(400);
    form.set('order', JSON.stringify(input));
    form.append('order', JSON.stringify(input));
    expect((await storeCheckout(request(), read)).status).toBe(400);
    form.set('order', JSON.stringify(input));
    form.append('prescription', new Blob(['image']));
    form.append('prescription', new Blob(['again']));
    expect((await storeCheckout(request(), read)).status).toBe(400);
    expect(mocks.submit).not.toHaveBeenCalled();
    form.delete('prescription');
    const res = await storeCheckout(request(), read);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(mocks.submit).toHaveBeenCalledWith(
      expect.objectContaining({ input, customerId: 'customer', organizationId: 'tenant' })
    );
  });
  it('puts the verified credential in a protected shop cookie only', async () => {
    mocks.verify.mockResolvedValue({ token: 'secret', expiresAt: new Date(Date.now() + 60000) });
    const res = await storeSession(
      request(
        {},
        JSON.stringify({
          ...address,
          action: 'verify',
          displayName: 'Buyer',
          phone: '+12025550145',
          otp: '812340',
        })
      )
    );
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('set-cookie')).toMatch(
      /df_pharmacy_shop=secret; Path=\/api\/pharmacy\/shop; HttpOnly; SameSite=Strict; .*Secure/
    );
  });
  it.each([
    { customerId: 'someone' },
    { payment: 'PREPAID' },
    { addressLine: 'Not for pickup' },
    { fulfillment: 'DELIVER' },
    { lines: [line, line] },
    { lines: [{ ...line, quantity: 0 }] },
    { lines: [{ ...line, quantity: 100 }] },
    { lines: [{ ...line, unitsPerPack: 0 }] },
    { lines: [{ ...line, prescriptionNeeded: false }] },
    { lines: [{ ...line, unitPriceMinor: -1 }] },
    { lines: Array.from({ length: 21 }, (_, i) => ({ ...line, packLevelId: 'unit' + i })) },
  ])('rejects malformed quotes and extra authority %o', (extra) =>
    expect(checkoutSchema.safeParse({ ...input, ...extra }).success).toBe(false)
  );
});
