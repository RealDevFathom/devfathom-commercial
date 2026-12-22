/**
 * WHA-1181 — a restaurant administrator with no staff profile saw the
 * notification poll denied, then retried twice more: three identical 403s in one
 * page load, repeated on every poll after it.
 */
import { createTRPCUntypedClient, TRPCClientError } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  activateCounterApprovalSession,
  clearCounterApprovalSession,
} from './pharmacy/counter-offline-transport';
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
  type Sent = { method: string; url: URL; headers: Headers };

  function clientRecording() {
    const sent: Sent[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://app.test');
      sent.push({ method: init?.method ?? 'GET', url, headers: new Headers(init?.headers) });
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

  it('keeps private hotel searches out of GET URLs and batches', async () => {
    const { client, sent } = clientRecording();
    await Promise.all([
      client.query('hotelReservations.search', { query: 'private-guest' }),
      client.query('hotelFrontDesk.board', { search: 'private-guest' }),
    ]);
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request.method).toBe('POST');
      expect(request.url.toString()).not.toContain('private-guest');
      expect(request.url.searchParams.has('batch')).toBe(false);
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

  /**
   * The till's approval proof used to ride on the batch request. Mutations no longer batch, so
   * the proof has to ride on the mutation's own request, and on nothing else.
   */
  describe('counter approval headers', () => {
    const approvalHeaders = [
      'x-pharmacy-approval-device',
      'x-terminal-session',
      'x-pharmacy-approval-proof',
    ];
    const enrolled = { deviceId: 'till', organizationId: 'org', branchId: 'branch' };

    function activeApprovalSession() {
      const claims = { ...enrolled, expiresAt: Date.now() + 3_600_000 };
      const sessionToken = `${btoa(JSON.stringify(claims))}.fixture`;
      const proofRequests: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (path: string) => {
          proofRequests.push(path);
          return Response.json({ proof: 'test-attestation' });
        })
      );
      activateCounterApprovalSession(enrolled, sessionToken);
      return { sessionToken, proofRequests };
    }

    afterEach(() => {
      clearCounterApprovalSession();
      vi.unstubAllGlobals();
    });

    it('sends an approval-carrying mutation unbatched with the approval headers', async () => {
      const { sessionToken, proofRequests } = activeApprovalSession();
      const { client, sent } = clientRecording();
      await Promise.all([
        client.mutation('pharmacySales.tender', { overLimitApproval: { pin: '000000' } }),
        client.mutation('pharmacySales.tender', {}),
        client.mutation('profile.update', { name: 'x' }),
      ]);

      expect(sent).toHaveLength(3);
      for (const request of sent) {
        expect(request.method).toBe('POST');
        expect(request.url.searchParams.get('batch')).toBeNull();
        expect(request.url.pathname.split('/').pop()).not.toContain(',');
      }
      const withProof = sent.filter((r) => r.headers.has('x-pharmacy-approval-proof'));
      expect(withProof).toHaveLength(1);
      expect(withProof[0].url.pathname).toBe('/api/trpc/pharmacySales.tender');
      expect(withProof[0].headers.get('x-pharmacy-approval-device')).toBe('till');
      expect(withProof[0].headers.get('x-terminal-session')).toBe(sessionToken);
      expect(withProof[0].headers.get('x-pharmacy-approval-proof')).toBe('test-attestation');
      for (const request of sent.filter((r) => r !== withProof[0]))
        for (const header of approvalHeaders) expect(request.headers.has(header)).toBe(false);
      expect(proofRequests).toEqual(['/api/pharmacy/counter/approval-proof']);
    });

    it('sends no approval headers on a mutation when no approval session is active', async () => {
      const { client, sent } = clientRecording();
      await client.mutation('pharmacySales.tender', { overLimitApproval: { pin: '000000' } });

      expect(sent).toHaveLength(1);
      expect(sent[0].url.searchParams.get('batch')).toBeNull();
      for (const header of approvalHeaders) expect(sent[0].headers.has(header)).toBe(false);
    });

    it('batches queries without the approval headers, beside an approved mutation', async () => {
      const { proofRequests } = activeApprovalSession();
      const { client, sent } = clientRecording();
      await Promise.all([
        client.query('pharmacySales.tenderOutcome', { overLimitApproval: { pin: '000000' } }),
        client.query('b.list'),
        client.query('c.list', undefined, { context: { independentSection: true } }),
        client.mutation('pharmacySales.tender', { overLimitApproval: { pin: '000000' } }),
      ]);

      expect(sent).toHaveLength(3);
      const batch = sent.filter((r) => r.url.searchParams.get('batch') === '1');
      expect(batch).toHaveLength(1);
      expect(batch[0].method).toBe('GET');
      expect(decodeURIComponent(batch[0].url.pathname)).toBe(
        '/api/trpc/pharmacySales.tenderOutcome,b.list'
      );
      for (const request of sent.filter((r) => r.method === 'GET'))
        for (const header of approvalHeaders) expect(request.headers.has(header)).toBe(false);
      const mutation = sent.find((r) => r.method === 'POST');
      expect(mutation?.url.searchParams.get('batch')).toBeNull();
      expect(mutation?.headers.get('x-pharmacy-approval-proof')).toBe('test-attestation');
      expect(proofRequests).toHaveLength(1);
    });
  });
});
