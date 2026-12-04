import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindCounterBrowser,
  CounterRequestError,
  counterSetupMessage,
  establishCounterSession,
  fetchCounterSnapshots,
  grantCounterQuota,
  renewCounterCredential,
  reserveCounterReceipts,
  unbindCounterBrowser,
} from './counter-offline-transport';

const token = 'synthetic-session-token';
const secret = 'synthetic-device-secret';
const device = {
  id: 'sample-counter',
  branchId: 'sample-branch',
  organizationId: 'sample-business',
};
const quota = { inventoryLotId: 'sample-lot', stockLocationId: 'sample-shelf', units: 100_000 };
const credentialExpiresAt = '2030-02-01T00:00:00.000Z';
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

function expectPost(operation: string, body: unknown, session?: string) {
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/pharmacy/counter/${operation}`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      ...(session ? { 'x-terminal-session': session } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function expectRefusal(request: Promise<unknown>, status: number, code: string) {
  await expect(request).rejects.toBeInstanceOf(CounterRequestError);
  await expect(request).rejects.toMatchObject({
    name: 'CounterRequestError',
    message: code,
    status,
    code,
  });
}

describe('offline counter HTTP requests', () => {
  it('binds using only the synthetic enrollment secret and browser credentials', async () => {
    const response = { device: { ...device, name: 'Sample counter' } };
    fetchMock.mockResolvedValueOnce(Response.json(response));
    await expect(bindCounterBrowser(secret)).resolves.toEqual(response);
    expectPost('bind', { secret });
  });

  it('unbinds with a bodyless DELETE, no terminal session, and no required response body', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(unbindCounterBrowser()).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/pharmacy/counter/bind', {
      method: 'DELETE',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: undefined,
    });
  });

  it('establishes a session without sending a token and preserves credential times and flags', async () => {
    const response = {
      sessionToken: token,
      device,
      snapshotPublicKey: 'test-public-key',
      credential: { expiresAt: credentialExpiresAt, expired: false, renewDue: true },
    };
    fetchMock.mockResolvedValueOnce(Response.json(response, { status: 201 }));
    await expect(establishCounterSession()).resolves.toEqual(response);
    expectPost('establish', {});
  });

  it.each([
    ['empty', []],
    [
      'populated',
      [{ signature: 'sample-signature', payload: ['sample'], envelope: { kind: 'CATALOG' } }],
    ],
  ] as const)('returns the %s snapshot list and public key', async (_label, snapshots) => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ snapshots, publicKey: 'sample-key', ignored: true })
    );
    await expect(fetchCounterSnapshots(token)).resolves.toEqual({
      snapshots,
      publicKey: 'sample-key',
    });
    expectPost('snapshot', {}, token);
  });

  it('returns only the new credential secret and expiry with no date rounding', async () => {
    const exactExpiry = '2030-02-01T00:00:00.001Z';
    fetchMock.mockResolvedValueOnce(
      Response.json({ secret, credentialExpiresAt: exactExpiry, device })
    );
    await expect(renewCounterCredential(token)).resolves.toEqual({
      secret,
      credentialExpiresAt: exactExpiry,
    });
    expectPost('renew', {}, token);
  });

  it.each([1, 100, 1_000])(
    'forwards a receipt block size of %s and returns the server block',
    async (size) => {
      const block = { id: 'sample-lease', blockStart: 1, nextNumber: 1, blockEnd: size };
      fetchMock.mockResolvedValueOnce(Response.json(block));
      await expect(reserveCounterReceipts(token, size)).resolves.toEqual(block);
      expectPost('lease', { size }, token);
    }
  );

  it.each([1, quota.units])(
    'forwards the exact stock bucket and %s units to the server',
    async (units) => {
      const input = { ...quota, units };
      const granted = { ...input, quotaUnits: units, consumedUnits: 0 };
      fetchMock.mockResolvedValueOnce(Response.json(granted));
      await expect(grantCounterQuota(token, input)).resolves.toEqual(granted);
      expectPost('quota', input, token);
    }
  );

  it('does not send an empty terminal-session header', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: 'invalid_terminal_session' }, { status: 401 })
    );
    await expectRefusal(fetchCounterSnapshots(''), 401, 'invalid_terminal_session');
    expectPost('snapshot', {});
  });
});

describe('offline counter HTTP refusals', () => {
  it('makes a single attempt and wraps an unreachable server as status zero', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('synthetic connection failure'));
    await expectRefusal(establishCounterSession(), 0, 'offline');
    expectPost('establish', {});
  });

  it.each([0, -1, 1.5, 1_001])(
    'keeps the server refusal for receipt block size %s',
    async (size) => {
      fetchMock.mockResolvedValueOnce(Response.json({ error: 'invalid_body' }, { status: 400 }));
      await expectRefusal(reserveCounterReceipts(token, size), 400, 'invalid_body');
      expectPost('lease', { size }, token);
    }
  );

  it.each([
    ['zero units', { ...quota, units: 0 }],
    ['negative units', { ...quota, units: -1 }],
    ['fractional units', { ...quota, units: 1.5 }],
    ['above maximum units', { ...quota, units: 100_001 }],
    ['empty lot', { ...quota, inventoryLotId: '' }],
    ['empty shelf', { ...quota, stockLocationId: '' }],
  ] as const)('keeps the server refusal for quota with %s', async (_label, input) => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'invalid_body' }, { status: 400 }));
    await expectRefusal(grantCounterQuota(token, input), 400, 'invalid_body');
    expectPost('quota', input, token);
  });

  it.each([
    ['wrong branch', 403, 'branch_forbidden'],
    ['device absent from this business', 401, 'unauthorized_device'],
    ['quota already reserved', 409, 'QUOTA_EXCEEDS_ON_HAND'],
    ['offline selling disabled', 409, 'offline_selling_off'],
  ] as const)('preserves the status and code for %s', async (_label, status, code) => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: code }, { status }));
    await expectRefusal(grantCounterQuota(token, quota), status, code);
    expectPost('quota', quota, token);
  });

  it.each([
    ['non-JSON', () => new Response('plain text', { status: 503 })],
    ['empty', () => new Response(null, { status: 503 })],
    ['JSON null', () => Response.json(null, { status: 503 })],
    ['JSON string', () => Response.json('service unavailable', { status: 503 })],
    ['missing error code', () => Response.json({}, { status: 503 })],
    ['non-string error code', () => Response.json({ error: 42 }, { status: 503 })],
  ] as const)('uses the generic code for a %s error response', async (_label, response) => {
    fetchMock.mockResolvedValueOnce(response());
    await expectRefusal(unbindCounterBrowser(), 503, 'unexpected_response');
  });

  it('lets passthrough operations represent a successful empty body as null', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(reserveCounterReceipts(token, 1)).resolves.toBeNull();
  });

  it.each([
    ['establish with no body', establishCounterSession, null],
    ['establish without token', establishCounterSession, { device }],
    ['establish without device', establishCounterSession, { sessionToken: token }],
    ['snapshot with no body', () => fetchCounterSnapshots(token), null],
    [
      'snapshot without a list',
      () => fetchCounterSnapshots(token),
      { snapshots: {}, publicKey: 'sample-key' },
    ],
    ['snapshot without a key', () => fetchCounterSnapshots(token), { snapshots: [] }],
    ['renewal with no body', () => renewCounterCredential(token), null],
    ['renewal without a secret', () => renewCounterCredential(token), { credentialExpiresAt }],
    ['renewal without an expiry', () => renewCounterCredential(token), { secret }],
  ] as const)('rejects malformed successful responses for %s', async (_label, operation, body) => {
    fetchMock.mockResolvedValueOnce(Response.json(body));
    await expectRefusal(operation(), 502, 'unexpected_response');
  });
});

describe('counterSetupMessage', () => {
  it.each([
    ['offline', 'keeps the last price list'],
    ['unauthorized_device', 'enrol it again'],
    ['device_revoked', 'its offline data was deleted'],
    ['device_credential_expired', 'Rotate credential'],
    ['unauthorized', 'Sign in again'],
    ['forbidden', 'cannot use the counter at this branch'],
    ['branch_forbidden', 'cannot use the counter at this branch'],
    ['module_disabled', 'not part of this workspace plan'],
    ['origin_denied', 'did not come from this site'],
    ['rate_limited', 'Wait a minute'],
    ['session_unavailable', 'not configured on this server'],
    ['QUOTA_EXCEEDS_ON_HAND', 'Another counter already holds that stock'],
    ['invalid_terminal_session', 'Reload the page'],
  ])('offers the right next step for %s', (code, words) => {
    expect(counterSetupMessage(new CounterRequestError(0, code))).toContain(words);
  });

  it('uses a generic, non-disclosing message for an unknown code or non-transport error', () => {
    const generic = 'The server did not accept the request. Nothing was changed on this computer.';
    expect(counterSetupMessage(new CounterRequestError(500, 'internal_error'))).toBe(generic);
    expect(counterSetupMessage(new Error('synthetic private details'))).toBe(generic);
    expect(counterSetupMessage(null)).toBe(generic);
  });
});
