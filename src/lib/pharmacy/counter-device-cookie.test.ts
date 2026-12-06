// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cookieCredentialAllowed,
  counterDeviceCookieOptions,
  counterDeviceCookieSecure,
  counterDeviceCredential,
  exactSameOrigin,
  PHARMACY_COUNTER_DEVICE_COOKIE,
  PHARMACY_COUNTER_DEVICE_COOKIE_MAX_AGE,
} from './counter-device-cookie';

const site = 'https://counter.example.test';
const route = '/api/pharmacy/counter';
const credential = `pcd_${'x'.repeat(39)}Y0_-`;
const cookie = (value: string) => `${PHARMACY_COUNTER_DEVICE_COOKIE}=${value}`;

function request(headers: HeadersInit = {}, method = 'POST', origin = site): Request {
  return new Request(`${origin}${route}`, { method, headers });
}

afterEach(() => vi.unstubAllEnvs());

describe('counterDeviceCredential', () => {
  it('accepts a 43-character bearer token without requiring an Origin', () => {
    expect(counterDeviceCredential(request({ authorization: `Bearer ${credential}` }))).toEqual({
      ok: true,
      secret: credential,
      cookie: false,
    });
  });

  it('locates and URL-decodes the device cookie among unrelated cookies', () => {
    const encoded = `%70${credential.slice(1)}`;
    expect(
      counterDeviceCredential(request({ cookie: `theme=dark; ${cookie(encoded)}; locale=en` }))
    ).toEqual({
      ok: true,
      secret: credential,
      cookie: true,
    });
  });

  it.each([undefined, 'theme=dark'])(
    'refuses a missing device credential with Cookie %j',
    (value) => {
      const headers = value === undefined ? undefined : { cookie: value };
      expect(counterDeviceCredential(request(headers))).toEqual({ ok: false, reason: 'missing' });
    }
  );

  it('treats an undecodable device cookie as missing', () => {
    expect(counterDeviceCredential(request({ cookie: cookie('%') }))).toEqual({
      ok: false,
      reason: 'missing',
    });
  });

  it.each([`Bearer ${credential}`, ''])(
    'refuses two credential channels including a present empty Authorization header (%j)',
    (authorization) => {
      expect(
        counterDeviceCredential(request({ authorization, cookie: cookie(credential) }))
      ).toEqual({
        ok: false,
        reason: 'ambiguous',
      });
    }
  );

  it.each(['', 'Basic abc', `bearer ${credential}`])(
    'refuses malformed Authorization %j',
    (authorization) => {
      expect(counterDeviceCredential(request({ authorization }))).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  );

  it.each([
    '',
    'pcd_',
    credential.slice(0, -1),
    `${credential}x`,
    `${credential.slice(0, -1)}!`,
    credential.slice(4),
  ])('rejects device token %j outside the exact grammar in either channel', (value) => {
    const channels: HeadersInit[] = [
      { authorization: `Bearer ${value}` },
      { cookie: cookie(value) },
    ];
    for (const headers of channels) {
      expect(counterDeviceCredential(request(headers))).toEqual({ ok: false, reason: 'malformed' });
    }
  });
});

describe('cookie request origin and method', () => {
  it('allows an exact-origin POST', () => {
    const sameSite = request({ origin: site });
    expect(exactSameOrigin(sameSite)).toBe(true);
    expect(cookieCredentialAllowed(sameSite)).toBe(true);
  });

  it.each([
    undefined,
    '',
    'null',
    'not-an-origin',
    'http://counter.example.test',
    'https://counter.example.test:444',
    'https://other.example.test',
  ])('refuses Origin %j for a state-changing request', (origin) => {
    const rejected = request(origin === undefined ? {} : { origin });
    expect(exactSameOrigin(rejected)).toBe(false);
    expect(cookieCredentialAllowed(rejected)).toBe(false);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'refuses a same-origin %s request using a cookie',
    (method) => {
      expect(cookieCredentialAllowed(request({ origin: site }, method))).toBe(false);
    }
  );

  it('accepts the public HTTPS origin declared by a proxy on an internal connection', () => {
    const proxied = request(
      { origin: site, 'x-forwarded-host': 'counter.example.test', 'x-forwarded-proto': 'https' },
      'POST',
      'http://localhost:3000'
    );
    expect(cookieCredentialAllowed(proxied)).toBe(true);
    expect(counterDeviceCookieSecure(proxied)).toBe(true);
  });

  it('ignores a different forwarded host on a public connection', () => {
    const headers = { 'x-forwarded-host': 'other.example.test' };
    expect(exactSameOrigin(request({ ...headers, origin: site }))).toBe(true);
    expect(exactSameOrigin(request({ ...headers, origin: 'https://other.example.test' }))).toBe(
      false
    );
  });
});

describe('counter device cookie attributes', () => {
  it('issues a host-only, HTTP-only strict credential at the counter API for 180 days', () => {
    expect(PHARMACY_COUNTER_DEVICE_COOKIE).toBe('df_pharmacy_counter_device');
    expect(counterDeviceCookieOptions(request(), PHARMACY_COUNTER_DEVICE_COOKIE_MAX_AGE)).toEqual({
      httpOnly: true,
      sameSite: 'strict',
      secure: true,
      path: route,
      maxAge: 15_552_000,
    });
  });

  it('clears the same cookie path with a zero lifetime and epoch expiry', () => {
    expect(counterDeviceCookieOptions(request(), 0)).toEqual({
      httpOnly: true,
      sameSite: 'strict',
      secure: true,
      path: route,
      maxAge: 0,
      expires: new Date(0),
    });
  });

  it('passes through a negative max-age without adding the zero-only expiry', () => {
    expect(counterDeviceCookieOptions(request(), -1)).toEqual({
      httpOnly: true,
      sameSite: 'strict',
      secure: true,
      path: route,
      maxAge: -1,
    });
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])(
    'permits a non-secure cookie over HTTP on %s only outside production',
    (host) => {
      const local = request({}, 'POST', `http://${host}:3000`);
      vi.stubEnv('NODE_ENV', 'development');
      expect(counterDeviceCookieSecure(local)).toBe(false);
      vi.stubEnv('NODE_ENV', 'production');
      expect(counterDeviceCookieSecure(local)).toBe(true);
    }
  );

  it.each(['localhost', '127.0.0.1', '[::1]'])(
    'keeps the Secure attribute over HTTPS on %s in development',
    (host) => {
      vi.stubEnv('NODE_ENV', 'development');
      expect(counterDeviceCookieSecure(request({}, 'POST', `https://${host}:3000`))).toBe(true);
    }
  );

  it('keeps the Secure attribute in production without reading a spoofed Host', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const spoofed = request({ host: '[::1]:3000' }, 'POST', 'http://counter.example.test');
    const readHeader = vi.spyOn(spoofed.headers, 'get');

    expect(counterDeviceCookieSecure(spoofed)).toBe(true);
    expect(readHeader).not.toHaveBeenCalled();
  });

  it('keeps the Secure attribute on non-local HTTP in development', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(counterDeviceCookieSecure(request({}, 'POST', 'http://counter.example.test'))).toBe(
      true
    );
  });

  it('keeps the Secure attribute when the request origin cannot be determined', () => {
    vi.stubEnv('NODE_ENV', 'test');
    const unknown = request({ origin: site, 'x-forwarded-proto': 'unsupported' });
    expect(exactSameOrigin(unknown)).toBe(false);
    expect(counterDeviceCookieSecure(unknown)).toBe(true);
  });
});
