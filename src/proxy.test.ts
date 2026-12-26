import { afterEach, describe, expect, it, vi } from 'vitest';

import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { config, proxy } from './proxy';

const ORIGINAL_BASE_DOMAIN = process.env.PLATFORM_BASE_DOMAIN;

afterEach(() => {
  process.env.PLATFORM_BASE_DOMAIN = ORIGINAL_BASE_DOMAIN;
});

function adminRequest(path: string) {
  return new Request(`http://admin.localhost:3000${path}`, {
    headers: { host: 'admin.localhost:3000' },
  });
}

function tenantRequest(path: string) {
  return new Request(`http://acme.localhost:3000${path}`, {
    headers: { host: 'acme.localhost:3000' },
  });
}

function authenticatedTenantRequest(path: string) {
  return new Request(`http://acme.localhost:3000${path}`, {
    headers: {
      host: 'acme.localhost:3000',
      cookie: 'authjs.session-token=opaque-session-token',
    },
  });
}

describe('platform host routing', () => {
  it('permits anonymous reads only on a single hosted shop path', async () => {
    const path = '/shop/00000000-0000-4000-8000-000000000001';
    const response = await proxy(tenantRequest(path));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await proxy(new Request(tenantRequest(path), { method: 'HEAD' }))).status).toBe(200);
    expect((await proxy(adminRequest(path))).status).toBe(404);
    const write = await proxy(new Request(tenantRequest(path), { method: 'POST' }));
    expect(write.status).toBe(405);
    expect(write.headers.get('Allow')).toBe('GET, HEAD');
    for (const other of [
      '/shop',
      path + '/manage',
      '/shopper',
      '/pharmacy/settings/online-store',
    ]) {
      expect((await proxy(tenantRequest(other))).status).toBe(307);
    }
  });

  it('loads platform auth only on platform login after tenant pharmacy requests', async () => {
    const getPlatformSession = vi.fn().mockResolvedValue(null);
    const loadPlatformAuth = vi.fn(() => ({ getPlatformSession }));
    vi.resetModules();
    vi.doMock('@/lib/platform/auth', loadPlatformAuth);
    try {
      const { proxy: freshProxy } = await import('./proxy');
      for (const path of ['/pharmacy/medicines', '/pharmacy/counter']) {
        const response = await freshProxy(authenticatedTenantRequest(path));
        expect(response.headers.get('x-middleware-next'), path).toBe('1');
      }
      await vi.dynamicImportSettled();
      expect(loadPlatformAuth).not.toHaveBeenCalled();

      const login = adminRequest('/platform/login');
      const response = await freshProxy(login);
      expect(loadPlatformAuth).toHaveBeenCalledOnce();
      expect(getPlatformSession).toHaveBeenCalledWith(login);
      expect(response.headers.get('x-middleware-next')).toBe('1');
    } finally {
      vi.doUnmock('@/lib/platform/auth');
      vi.resetModules();
    }
  });

  it('sets a unique nonce policy on document requests without unsafe-inline scripts', async () => {
    const first = await proxy(tenantRequest('/login'));
    const second = await proxy(tenantRequest('/login'));
    const firstPolicy = first.headers.get('content-security-policy');
    const secondPolicy = second.headers.get('content-security-policy');

    expect(firstPolicy).toMatch(/script-src 'self' 'nonce-[^']+'/);
    expect(firstPolicy).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(secondPolicy).not.toBe(firstPolicy);
  });

  it('preserves the workspace evidence sandbox through the proxy', async () => {
    for (const route of [
      '/api/platform/workspace-requests/lead?document=1',
      '/api/platform/workspace-%72equests/lead',
    ]) {
      const response = await proxy(adminRequest(route));
      const policy = response.headers.get('content-security-policy');
      expect(policy).toMatch(/script-src 'self' 'nonce-[^']+'/);
      expect(policy).toMatch(/; sandbox$/);
    }
    const unrelated = await proxy(adminRequest('/api/platform/session'));
    expect(unrelated.headers.get('content-security-policy')).not.toContain('sandbox');
  });

  it('never redirects framework assets away from their asset URL', async () => {
    const response = await proxy(adminRequest('/_next/static/chunks/app.js'));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
  });

  it('keeps the admin host out of tenant pages', async () => {
    const response = await proxy(adminRequest('/dashboard'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://admin.localhost:3000/platform');
  });

  it('keeps platform pages and interactive APIs off tenant hosts', async () => {
    const page = await proxy(tenantRequest('/platform/login'));
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('http://acme.localhost:3000/dashboard');

    const api = await proxy(tenantRequest('/api/platform/session'));
    expect(api.status).toBe(404);
    await expect(api.json()).resolves.toEqual({ error: 'Not found.' });
  });

  it('allows the bearer-authenticated cron worker on the canonical deployment host', async () => {
    const response = await proxy(tenantRequest('/api/platform/jobs/process'));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });

  it('allows unauthenticated POS access without a login redirect', async () => {
    const response = await proxy(tenantRequest('/pos'));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
  });

  it('allows demo entry and APIs publicly while marking them noindex', async () => {
    for (const path of [
      '/demo',
      '/demo/agency',
      '/demo/restaurant',
      '/demo/pharmacy',
      '/demo/hotel',
      '/demo/university',
      '/demo/restaurants',
      '/demo/restaurants/seats',
    ]) {
      const response = await proxy(tenantRequest(path));
      expect(response.status).toBe(200);
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(response.headers.get('location')).toBeNull();
    }
    const unrelated = await proxy(tenantRequest('/demolition'));
    expect(unrelated.status).toBe(307);
  });

  it('serves hosted receipt links without a session, never indexed, cached or referred', async () => {
    const response = await proxy(tenantRequest('/receipt/0123456789abcdefghjkmnpqrstvwxyz'));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('private, no-store');

    const sibling = await proxy(tenantRequest('/receipts'));
    expect(sibling.status).toBe(307);
    expect(sibling.headers.get('x-robots-tag')).toBeNull();
  });

  it('allows public occurrence links without exposing authenticated meetings pages', async () => {
    const publicMeeting = await proxy(tenantRequest('/meet/occurrence-public-id'));
    expect(publicMeeting.status).toBe(200);
    expect(publicMeeting.headers.get('x-middleware-next')).toBe('1');
    expect(publicMeeting.headers.get('location')).toBeNull();

    const meetingsWorkspace = await proxy(tenantRequest('/meetings'));
    expect(meetingsWorkspace.status).toBe(307);
    expect(meetingsWorkspace.headers.get('location')).toBe(
      'http://acme.localhost:3000/login?callbackUrl=%2Fmeetings'
    );
  });
});

describe('DEV-961 the request method for the approval-authenticator gate', () => {
  it('forwards the real method on every request, overwriting any value the client sent', async () => {
    for (const method of ['GET', 'POST', 'PUT']) {
      const response = await proxy(
        new Request('http://acme.localhost:3000/pharmacy/inventory', {
          method,
          headers: {
            host: 'acme.localhost:3000',
            cookie: 'authjs.session-token=opaque-session-token',
            // A client claiming a page render while it posts a form.
            'x-devfathom-request-method': 'GET',
            ...(method === 'GET' ? {} : { 'content-type': 'multipart/form-data; boundary=x' }),
          },
          ...(method === 'GET' ? {} : { body: '--x--' }),
        })
      );
      expect(response.headers.get('x-middleware-request-x-devfathom-request-method')).toBe(method);
    }
  });
});

describe('public paths', () => {
  it('stays public for an entry and every path beneath it', async () => {
    for (const path of [
      '/login',
      '/invite/token-1',
      '/forgot-password',
      '/reset-password/token-1',
      '/sso/complete',
      '/terminal',
      '/pos',
      '/pos/orders',
      '/kds',
      '/meet/occurrence-public-id',
      '/brand',
      '/brand/preview',
      '/wallet',
      '/wallet/join/token-1',
      '/my-pharmacy',
      '/my-pharmacy/join/token-1',
    ]) {
      const response = await proxy(tenantRequest(path));
      expect(response.headers.get('location'), path).toBeNull();
      expect(response.headers.get('x-middleware-next'), path).toBe('1');
    }
  });

  it('sends a longer sibling of a public entry to sign-in, matching whole segments only', async () => {
    for (const path of [
      '/loginx',
      '/invites',
      '/forgot-passwords',
      '/ssox',
      '/terminals',
      '/positions',
      '/possible',
      '/kdsx',
      '/branding',
      '/walletx',
      '/wallets/join',
      '/my-pharmacyx',
    ]) {
      const response = await proxy(tenantRequest(path));
      expect(response.status, path).toBe(307);
      expect(response.headers.get('location'), path).toBe(
        `http://acme.localhost:3000/login?callbackUrl=${encodeURIComponent(path)}`
      );
    }
  });
});

describe('actor-facing tenant URLs', () => {
  it('removes a forbidden cross-tenant organization id before rendering the dashboard', async () => {
    const response = await proxy(
      authenticatedTenantRequest(
        '/dashboard?organizationId=org_restaurant_b_forbidden&view=operations'
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://acme.localhost:3000/dashboard?view=operations'
    );
    expect(response.headers.get('location')).not.toContain('org_restaurant_b_forbidden');
  });

  it('canonicalizes valid tenant navigation without exposing its internal id', async () => {
    const response = await proxy(
      authenticatedTenantRequest('/dashboard?organizationId=org_restaurant_a&view=operations')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'http://acme.localhost:3000/dashboard?view=operations'
    );
  });

  it('keeps refresh canonical and cleans a raw-id history revisit again', async () => {
    const canonical = await proxy(authenticatedTenantRequest('/dashboard?view=operations'));
    expect(canonical.status).toBe(200);
    expect(canonical.headers.get('location')).toBeNull();

    const revisited = await proxy(
      authenticatedTenantRequest('/dashboard?organizationId=org_restaurant_a&view=operations')
    );
    expect(revisited.headers.get('location')).toBe(
      'http://acme.localhost:3000/dashboard?view=operations'
    );
  });

  it('does not copy an internal organization id into an unauthenticated login URL', async () => {
    const response = await proxy(tenantRequest('/dashboard?organizationId=org_restaurant_a'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://acme.localhost:3000/dashboard');
    expect([...response.headers]).not.toContainEqual(
      expect.arrayContaining([expect.any(String), expect.stringContaining('org_restaurant_a')])
    );
  });
});

it('preserves query parameters in the signed-out login callback', async () => {
  const response = await proxy(tenantRequest('/pharmacy/counter?lane=1&filter=a%2Bb'));
  const target = new URL(response.headers.get('location')!);
  expect(target.pathname).toBe('/login');
  expect(target.searchParams.get('callbackUrl')).toBe('/pharmacy/counter?lane=1&filter=a%2Bb');
});

it('lets only the exact supplier document upload route use the bounded multipart reader', () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  expect(matches('/api/pharmacy/supplier-documents/upload')).toBe(false);
  expect(matches('/api/pharmacy/supplier-documents/upload/other')).toBe(true);
  expect(matches('/api/pharmacy/supplier-documents/upload-other')).toBe(true);
});

it('streams only the payment photo upload through the bounded multipart reader', () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  expect(matches('/api/pharmacy/payment-photo/upload?tender=t1')).toBe(false);
  expect(matches('/api/pharmacy/payment-photo')).toBe(true);
  expect(matches('/api/pharmacy/payment-photo/upload/other')).toBe(true);
  expect(matches('/api/pharmacy/payment-photo/upload-other')).toBe(true);
});

it('streams exact tRPC and portal upload routes without exempting their siblings', () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  for (const route of [
    '/api/trpc/passwordReset.request',
    '/api/trpc/trelloImport.importBoard,write?batch=1',
    '/api/pharmacy/portal/prescription-upload',
    '/api/pharmacy/shop/checkout',
  ]) {
    expect(matches(route), route).toBe(false);
  }
  for (const route of [
    '/api/trpc-other/passwordReset.request',
    '/api/trpc/passwordReset.request/nested',
    '/api/pharmacy/portal/request',
    '/api/pharmacy/portal/prescription-upload-other',
    '/api/pharmacy/shop/checkout-other',
    '/api/pharmacy/shop/session',
  ]) {
    expect(matches(route), route).toBe(true);
  }
});

it('serves only the single supplier order page privately without a session', async () => {
  for (const path of ['/supplier/po/unknown', '/supplier/po/synthetic.token.signature']) {
    const response = await proxy(tenantRequest(path));
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-robots-tag')).toContain('noindex');
  }
  for (const path of ['/supplier', '/supplier/po', '/supplier/po/order/manage'])
    expect((await proxy(tenantRequest(path))).status).toBe(307);
});
