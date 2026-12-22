/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const harness = vi.hoisted(() => ({ limit: vi.fn(), resolve: vi.fn(), book: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: harness.limit, clientIp: () => '192.0.2.1' }));
vi.mock('@/lib/tenancy/host', () => ({
  requestHost: (request: Request) => new URL(request.url).hostname,
  resolveExplicitOrganizationByHost: harness.resolve,
}));
vi.mock('@/server/hotel-guest-links', () => ({
  privateDigest: (text: string) => createHash('sha256').update(text).digest('hex'),
}));
vi.mock('@/server/hotel-direct-booking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/hotel-direct-booking')>()),
  publicBooking: harness.book,
}));

import { POST } from './route';

function request(body: unknown, origin = 'https://harbour.example.test') {
  return POST(
    new Request('https://harbour.example.test/api/book/harbour', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug: 'harbour' }) }
  );
}

describe('anonymous direct booking transport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    harness.limit.mockResolvedValue({ ok: true });
    harness.resolve.mockResolvedValue({ id: 'organization' });
    harness.book.mockResolvedValue({ kind: 'property', name: 'Harbour' });
  });
  it('denies browser cross-origin, overlarge data and attempts to choose an organization before lookup', async () => {
    expect((await request({ action: 'property' }, 'https://other.example.test')).status).toBe(403);
    expect((await request({ action: 'property', organizationId: 'other' })).status).toBe(400);
    expect((await request({ action: 'stay', token: 'a'.repeat(8500) })).status).toBe(400);
    expect(harness.resolve).not.toHaveBeenCalled();
  });
  it('rate limits a private token by digest before tenant lookup', async () => {
    const token = 'a'.repeat(64);
    harness.limit.mockImplementation(async (key: string) => ({
      ok: !key.includes('direct:link:'),
      retryAfter: 15,
    }));
    const res = await request({ action: 'stay', token });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('15');
    expect(JSON.stringify(harness.limit.mock.calls)).not.toContain(token);
    expect(harness.resolve).not.toHaveBeenCalled();
  });
  it('never allows shared hosts or caches public responses and never echoes thrown messages', async () => {
    harness.resolve.mockResolvedValueOnce(null);
    expect((await request({ action: 'property' })).status).toBe(404);
    expect(harness.book).not.toHaveBeenCalled();
    const ok = await request({ action: 'property' });
    expect(harness.resolve).toHaveBeenCalledWith('harbour.example.test');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toContain('no-store');
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
    harness.book.mockRejectedValueOnce(new Error('private detail'));
    const error = await request({ action: 'property' });
    expect(error.status).toBe(503);
    expect(await error.text()).not.toContain('private detail');
  });
});
