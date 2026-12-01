/**
 * WHA-1181 — a restaurant administrator with no staff profile saw the
 * notification poll denied, then retried twice more: three identical 403s in one
 * page load, repeated on every poll after it.
 */
import { createTRPCUntypedClient, TRPCClientError } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { describe, expect, it } from 'vitest';

import { retryQuery, trpcLinks } from './trpc-provider';

/** A client error shaped the way the tRPC HTTP link builds one. */
function clientError(code: string) {
  const error = new TRPCClientError('denied');
  Object.defineProperty(error, 'data', { value: { code }, configurable: true });
  return error;
}

describe('retryQuery', () => {
  it('does not retry a FORBIDDEN answer even on the first failure', () => {
    expect(retryQuery(0, clientError('FORBIDDEN'))).toBe(false);
  });

  it('does not retry UNAUTHORIZED, which is already handled by a redirect', () => {
    expect(retryQuery(0, clientError('UNAUTHORIZED'))).toBe(false);
  });

  it.each(['INTERNAL_SERVER_ERROR', 'TIMEOUT', 'TOO_MANY_REQUESTS'])(
    'keeps the default three attempts for %s',
    (code) => {
      expect(retryQuery(0, clientError(code))).toBe(true);
      expect(retryQuery(2, clientError(code))).toBe(true);
      expect(retryQuery(3, clientError(code))).toBe(false);
    }
  );

  it('keeps retrying a transport failure that carries no tRPC code at all', () => {
    expect(retryQuery(0, new Error('network down'))).toBe(true);
    expect(retryQuery(3, new Error('network down'))).toBe(false);
  });
});

/**
 * P01 — the server runs each request in one transaction and refuses a POST that names more
 * than one procedure. The client must therefore never batch mutations; queries stay batched.
 */
describe('trpcLinks', () => {
  type Sent = { method: string; url: URL };

  function clientRecording() {
    const sent: Sent[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://app.test');
      sent.push({ method: init?.method ?? 'GET', url });
      const paths = decodeURIComponent(url.pathname.replace('/api/trpc/', '')).split(',');
      const entry = { result: { data: superjson.serialize({ ok: true }) } };
      const body = url.searchParams.get('batch') === '1' ? paths.map(() => entry) : entry;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
    const client = createTRPCUntypedClient<AnyTRPCRouter>({
      links: trpcLinks('http://app.test', fetch),
    });
    return { client, sent };
  }

  it('sends each mutation on its own, unbatched request', async () => {
    const { client, sent } = clientRecording();
    await Promise.all([
      client.mutation('pharmacyApInvoices.pay', { amountMinor: 1 }),
      client.mutation('pharmacyApInvoices.pay', { amountMinor: 2 }),
      client.mutation('pharmacyJournal.post', {}),
    ]);

    expect(sent).toHaveLength(3);
    for (const request of sent) {
      expect(request.method).toBe('POST');
      expect(request.url.searchParams.get('batch')).toBeNull();
      expect(request.url.pathname.split('/').pop()).not.toContain(',');
    }
  });

  it('still batches concurrent queries into one GET request', async () => {
    const { client, sent } = clientRecording();
    await Promise.all([client.query('a.list'), client.query('b.list')]);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url.searchParams.get('batch')).toBe('1');
    expect(decodeURIComponent(sent[0].url.pathname)).toBe('/api/trpc/a.list,b.list');
  });

  it('keeps an independent-section query off the batch', async () => {
    const { client, sent } = clientRecording();
    await Promise.all([
      client.query('a.list', undefined, { context: { independentSection: true } }),
      client.query('b.list'),
    ]);

    expect(sent).toHaveLength(2);
    expect(
      sent.find((r) => r.url.pathname.endsWith('/a.list'))?.url.searchParams.get('batch')
    ).toBeNull();
  });
});
