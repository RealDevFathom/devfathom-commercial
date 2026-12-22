/**
 * The transaction boundary at `/api/trpc`.
 *
 * Every tRPC request runs inside one `withTenantDb` transaction, and the fetch
 * adapter runs *inside* that transaction's callback. `fetchRequestHandler` never
 * rejects — a resolver that throws comes back as a fulfilled error `Response` —
 * so the callback used to resolve normally and the transaction COMMITTED the
 * writes the failed procedure had already made. PostgreSQL aborts a transaction
 * by itself only for SQL errors, so an application-level failure (a failed event
 * write, a thrown invariant) was invisible to it.
 *
 * These tests exercise the REAL `withTenantDb`/`exposeNestedTransaction` wrapper
 * and the REAL installed `fetchRequestHandler` against a real router, with only
 * the Prisma client replaced by a double that records COMMIT on a resolved
 * callback and ROLLBACK on a rejected one. That is the same composition the
 * route builds in production, so what is pinned here is the control flow, not a
 * mock's opinion.
 *
 * Not covered here, and still owed to a migrated multi-connection PostgreSQL/RLS
 * acceptance run: that ROLLBACK actually discards the rows, that RLS holds
 * across the boundary, and concurrent behaviour.
 */
import { oversizedRequest } from '../../../../tests/fixtures/bounded-request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  /** Rows the current transaction has written, restored on ROLLBACK. */
  writes: [] as string[],
  /** One entry per transaction, in order. */
  outcomes: [] as string[],
  isolationLevels: [] as (string | undefined)[],
  serializeBranchReads: false,
  /** GUC statements the tenant scope issued before handing over the client. */
  scopeStatements: [] as string[],
  scopeTenants: [] as string[],
  scopeActors: [] as string[],
  credential: { failedAttempts: 0, lockedUntil: null as Date | null },
  verifyPin: vi.fn(),
}));

// DEV-879: these fixtures model an approver with no approval authenticator, so the PIN is
// checked exactly as before. approval-authenticator.test.ts covers the authenticator path.
vi.mock('@/lib/approval-authenticator', async () => {
  const { verifyOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
  return {
    verifyApprovalSecret: async (
      _db: unknown,
      input: { secret: string; credentialHash: string }
    ) =>
      (await verifyOperatorCredential('PIN', input.secret, input.credentialHash)) ? 'PIN' : null,
  };
});
vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', () => ({ can: vi.fn(async () => true) }));
vi.mock('@/lib/restaurant/operator-credentials', async () => ({
  ...(await vi.importActual<typeof import('@/lib/restaurant/operator-credentials')>(
    '@/lib/restaurant/operator-credentials'
  )),
  verifyOperatorCredential: harness.verifyPin,
}));

vi.mock('@/lib/db', () => {
  const tx = {
    $queryRawUnsafe: async (sql: string, organizationId: string, userId: string) => {
      harness.scopeTenants.push(organizationId);
      harness.scopeActors.push(userId);
      harness.scopeStatements.push(sql);
      return [];
    },
    ledger: {
      create: async ({ data }: { data: { label: string } }) => {
        harness.writes.push(data.label);
        return data;
      },
    },
  };

  return {
    db: {
      async $transaction(
        run: (client: typeof tx) => Promise<unknown>,
        options?: { isolationLevel?: string }
      ) {
        harness.isolationLevels.push(options?.isolationLevel);
        const snapshot = [...harness.writes];
        // Each connection buffers its own credential writes. An outer rollback
        // cannot undo a credential update committed on a separate connection.
        let credentialUpdate: typeof harness.credential | undefined;
        const client = {
          ...tx,
          $queryRaw: async () => [],
          user: { findFirst: async () => ({ id: 'user_1', status: 'ACTIVE' }) },
          restaurantOperatorCredential: {
            findFirst: async () => ({
              id: 'credential',
              credentialHash: 'hash',
              ...(credentialUpdate ?? harness.credential),
              staffProfile: {
                status: 'ACTIVE',
                user: { id: 'witness', organizationId: 'org_acme', status: 'ACTIVE' },
              },
            }),
            update: async ({ data }: { data: typeof harness.credential }) => {
              credentialUpdate = data;
              return data;
            },
          },
        };
        try {
          const result = await run(client);
          if (credentialUpdate) harness.credential = credentialUpdate;
          harness.outcomes.push('COMMIT');
          return result;
        } catch (error) {
          harness.writes.splice(0, harness.writes.length, ...snapshot);
          harness.outcomes.push('ROLLBACK');
          throw error;
        }
      },
    },
  };
});

// A real router, with the production transformer, so the assertions below read
// the serialization the client actually receives.
vi.mock('@/server/routers/_app', async () => {
  const { initTRPC, TRPCError } = await import('@trpc/server');
  const superjson = (await import('superjson')).default;
  const { authorizeControlledRestoration, ControlledRestorationDenied } =
    await import('@/lib/pharmacy/controlled-restoration-authorization');

  const t = initTRPC
    .context<{
      db: { ledger: { create: (args: { data: { label: string } }) => Promise<unknown> } };
      platformDb: { ledger: { create: (args: { data: { label: string } }) => Promise<unknown> } };
    }>()
    .create({ transformer: superjson });

  return {
    appRouter: t.router({
      witnessPin: t.procedure.mutation(async ({ ctx }) => {
        try {
          await authorizeControlledRestoration(
            ctx.db as never,
            { organizationId: 'org_acme', branchId: 'branch', actorId: 'user_1' },
            { staffProfileId: 'staff', pin: '1234' },
            'pharmacy:safety'
          );
        } catch (error) {
          if (error instanceof ControlledRestorationDenied) {
            throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
          }
          throw error;
        }
        return { witnessed: true };
      }),
      write: t.procedure.mutation(async ({ ctx }) => {
        await ctx.db.ledger.create({ data: { label: 'requisition' } });
        return { committed: true };
      }),
      // The shape of the reported defect: the draft and its idempotency action
      // are written, then the event that gives them meaning fails.
      writeThenFail: t.procedure.mutation(async ({ ctx }) => {
        await ctx.db.ledger.create({ data: { label: 'draft' } });
        await ctx.db.ledger.create({ data: { label: 'action' } });
        throw new Error('event failed');
      }),
      invitations: t.router({ get: t.procedure.query(() => true) }),
      passwordReset: t.router({
        validate: t.procedure.query(() => true),
        request: t.procedure.mutation(async ({ ctx }) => {
          await ctx.db.ledger.create({ data: { label: 'anonymous-action' } });
          throw new Error('anonymous event failed');
        }),
      }),
      pharmacySupplierLinks: t.router({
        get: t.procedure.query(() => true),
        submit: t.procedure.input((value: unknown) => value).mutation(({ input }) => input),
      }),
      trelloImport: t.router({
        importBoard: t.procedure.input((value: unknown) => value).mutation(({ input }) => input),
      }),
      read: t.procedure.query(() => ({ read: true })),
      pharmacySales: t.router({
        counterSearch: t.procedure.query(() => []),
        closePreview: t.procedure.query(() => ({})),
        shiftReport: t.procedure.query(() => ({})),
      }),
      pharmacyInventory: t.router({
        shelfLabels: t.procedure.query(() => []),
      }),
      pharmacyOffline: t.router({
        refusedReceipts: t.procedure.query(() => []),
        matchingUnpaidSales: t.procedure.query(() => []),
      }),
      pharmacyReports: t.router({
        visualChart: t.procedure.query(() => ({ chart: true })),
        winBackPreview: t.procedure.query(() => ({ preview: true })),
        winBackPreviewHistory: t.procedure.query(() => []),
      }),
      // A deliberate refusal: the caller is told exactly this, and nothing failed.
      refuse: t.procedure.mutation(() => {
        throw new TRPCError({ code: 'CONFLICT', message: 'Already taken.' });
      }),
      // A query that fails after an incidental write — the shape of one broken
      // widget on a page whose other queries share its GET batch.
      readThenFail: t.procedure.query(async ({ ctx }) => {
        await ctx.db.ledger.create({ data: { label: 'cache' } });
        throw new Error('lookup failed');
      }),
      aiSettings: t.router({
        write: t.procedure.mutation(async ({ ctx }) => {
          await ctx.platformDb.ledger.create({ data: { label: 'platform-setting' } });
          return { committed: true };
        }),
        fail: t.procedure.mutation(() => {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'invalid setting' });
        }),
      }),
    }),
  };
});

vi.mock('@/server/trpc', () => ({
  createTRPCContext: async (opts: { db: unknown; serializeBranchReads?: boolean }) => {
    harness.serializeBranchReads = opts.serializeBranchReads ?? false;
    return { db: opts.db };
  },
}));

const mocks = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  rateLimit: vi.fn(),
  requireOrganizationForRequest: vi.fn(),
  resolveOrganizationById: vi.fn(),
  resolveExplicitOrganizationByHost: vi.fn(),
}));

vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  rateLimit: mocks.rateLimit,
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/lib/auth/anonymous-tenant', () => ({
  organizationForAnonymousToken: vi.fn(async () => null),
}));
vi.mock('@/lib/auth/anonymous-rate-limit', () => ({
  admitAnonymousRequest: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/lib/tenancy/host', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tenancy/host')>('@/lib/tenancy/host');
  return {
    ...actual,
    requireOrganizationForRequest: mocks.requireOrganizationForRequest,
    resolveOrganizationById: mocks.resolveOrganizationById,
    resolveExplicitOrganizationByHost: mocks.resolveExplicitOrganizationByHost,
  };
});

import { createTRPCUntypedClient, httpBatchLink, httpLink, TRPCClientError } from '@trpc/client';
import { admitAnonymousRequest } from '@/lib/auth/anonymous-rate-limit';
import { organizationForAnonymousToken } from '@/lib/auth/anonymous-tenant';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { TenantHostError } from '@/lib/tenancy/host';
import { MAX_TRELLO_REQUEST_BYTES, TRELLO_LIMIT_MESSAGE } from '@/types/trello-import-limits';
import { SUPPLIER_LINK_GENERIC_MESSAGE } from '@/lib/auth/anonymous-access';
import { issueSupplierActionLink } from '@/lib/pharmacy/supplier-action-links';
import {
  SUPPLIER_ACCESS_HEADER,
  SUPPLIER_DOCUMENT_TOKEN_HEADER,
} from '@/lib/pharmacy/supplier-document-contract';
import { POST as uploadSupplierDocument } from '../pharmacy/supplier-documents/upload/route';
import { ApprovalAuthenticatorSetupRequiredError } from '@/lib/auth/session-state';
import { GET, POST } from './[trpc]/route';

const ORGANIZATION = { id: 'org_acme', slug: 'acme', status: 'ACTIVE' };
const SESSION = { expires: 'later', user: { id: 'user_1', organizationId: 'org_acme' } };

const ENDPOINT = 'http://acme.example.com/api/trpc';
const url = (path: string, query = '') => `${ENDPOINT}/${path}${query}`;

/** A signed-in mutation call, batched exactly as `httpBatchLink` sends them. */
function mutate(paths: string[], headers: Record<string, string> = {}) {
  const input = Object.fromEntries(paths.map((_path, index) => [String(index), { json: null }]));
  return POST(
    new Request(url(paths.join(','), '?batch=1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(input),
    })
  );
}

/**
 * The client the app actually configures — real `httpBatchLink`, real superjson,
 * real result decoding — with its fetch routed straight into the route handler.
 * Whether a caller sees success or failure is decided by tRPC's own
 * `transformResult`, not by this test's reading of the body.
 */
const client = createTRPCUntypedClient<AnyTRPCRouter>({
  links: [
    httpBatchLink({
      url: ENDPOINT,
      transformer: superjson,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        POST(new Request(input as string, init))) as typeof fetch,
    }),
  ],
});

/** What the app sends mutations on since P01: one request per call. */
const unbatchedClient = createTRPCUntypedClient<AnyTRPCRouter>({
  links: [
    httpLink({
      url: ENDPOINT,
      transformer: superjson,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        POST(new Request(input as string, init))) as typeof fetch,
    }),
  ],
});

type Settled = PromiseSettledResult<unknown>;
const reason = (settled: Settled) =>
  settled.status === 'rejected' ? (settled.reason as TRPCClientError<AnyTRPCRouter>) : null;

beforeEach(() => {
  vi.clearAllMocks();
  harness.writes.length = 0;
  harness.outcomes.length = 0;
  harness.isolationLevels.length = 0;
  harness.serializeBranchReads = false;
  harness.scopeStatements.length = 0;
  harness.scopeTenants.length = 0;
  harness.scopeActors.length = 0;
  harness.credential = { failedAttempts: 0, lockedUntil: null };
  harness.verifyPin.mockReset().mockResolvedValue(false);
  mocks.resolveTenantActor.mockResolvedValue({ session: SESSION, support: null });
  mocks.requireOrganizationForRequest.mockResolvedValue(ORGANIZATION);
});

describe('durable witness PIN lockout through HTTP', () => {
  it('accepts a fresh valid PIN and clears prior failed attempts', async () => {
    harness.credential.failedAttempts = 2;
    harness.verifyPin.mockResolvedValue(true);
    expect((await mutate(['witnessPin'])).status).toBe(200);
    expect(harness.credential).toEqual({ failedAttempts: 0, lockedUntil: null });
    expect(harness.outcomes).toEqual(['COMMIT', 'COMMIT']);
  });

  it('commits each failed attempt despite request rollback and refuses a correct PIN while locked', async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect((await mutate(['witnessPin'])).status).toBe(403);
      expect(harness.credential.failedAttempts).toBe(attempt < 5 ? attempt : 0);
    }
    expect(harness.credential.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(harness.outcomes).toEqual(
      Array.from({ length: 5 }, () => ['COMMIT', 'ROLLBACK']).flat()
    );
    expect(harness.verifyPin).toHaveBeenCalledTimes(5);
    harness.verifyPin.mockResolvedValue(true);
    expect((await mutate(['witnessPin'])).status).toBe(403);
    expect(harness.verifyPin).toHaveBeenCalledTimes(5);
    expect(harness.writes).toEqual([]);
    expect(harness.scopeTenants.every((id) => id === 'org_acme')).toBe(true);
    expect(harness.scopeActors.every((id) => id === 'user_1')).toBe(true);
  });

  // P01: a sibling mutation can no longer share the PIN attempt's request. The batch is refused
  // before any transaction opens, so no attempt is made, counted or reset by it.
  it('refuses a PIN attempt batched with a sibling mutation before any attempt is made', async () => {
    const response = await mutate(['write', 'witnessPin']);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.json.data.code).toBe('BAD_REQUEST');
    expect(harness.verifyPin).not.toHaveBeenCalled();
    expect(harness.credential).toEqual({ failedAttempts: 0, lockedUntil: null });
    expect(harness.writes).toEqual([]);
    expect(harness.outcomes).toEqual([]);
  });
});

describe('a procedure that fails after writing', () => {
  it('binds only the verified session actor despite forged request headers', async () => {
    await mutate(['write'], { 'x-user-id': 'forged', 'x-actor-id': 'forged' });
    expect(harness.scopeActors).toEqual(['user_1']);
  });

  it('rolls the owning transaction back instead of committing a partial draft', async () => {
    const response = await mutate(['writeThenFail']);

    // The error still reaches the caller, with tRPC's own status and shape.
    expect(response.status).toBe(500);
    const body = (await response.json()) as [{ error: { json: { message: string } } }];
    expect(body[0].error.json.message).toBe('event failed');

    // The boundary: one transaction, rolled back, retaining nothing.
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });

  // P01: two mutations may no longer share one request, and so one transaction.
  // The batch is refused as a whole, before a transaction opens or a resolver
  // runs, so nothing can come back wearing a `result` and nothing is written.
  it('refuses a batch of two mutations before any transaction, never with a result', async () => {
    const response = await mutate(['write', 'writeThenFail']);

    expect(response.status).toBe(400);
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
    expect(harness.scopeStatements).toEqual([]);

    // One envelope for the whole request, which httpBatchLink applies to every
    // operation it sent, so each caller's promise rejects.
    type Envelope = { error: { json: { message: string; data: { code: string } } } };
    const body = (await response.json()) as Envelope;
    expect(Array.isArray(body)).toBe(false);
    expect(body).not.toHaveProperty('result');
    expect(body.error.json.data.code).toBe('BAD_REQUEST');
    expect(body.error.json.message).toMatch(/one mutation per request/i);
  });

  it('rejects both promises of a batching client, with no ID for any row', async () => {
    const settled = await Promise.allSettled([
      client.mutation('write'),
      client.mutation('writeThenFail'),
    ]);

    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);

    // The caller is told both calls failed, and why.
    expect(settled.map((entry) => entry.status)).toEqual(['rejected', 'rejected']);
    expect(reason(settled[0])?.data?.code).toBe('BAD_REQUEST');
    expect(reason(settled[1])?.data?.code).toBe('BAD_REQUEST');
    expect(reason(settled[0])?.message).toMatch(/one mutation per request/i);
  });

  it('still rolls back a single failing mutation and reports its own failure', async () => {
    const settled = await Promise.allSettled([unbatchedClient.mutation('writeThenFail')]);

    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
    expect(reason(settled[0])?.message).toBe('event failed');
  });
});

describe('platform AI settings batches', () => {
  // P01: the platform transaction is per request too, so a batch of settings
  // mutations is refused before it opens, and no sibling can report success.
  it('refuses a batch of settings mutations and returns no false success', async () => {
    const response = await mutate(['aiSettings.write', 'aiSettings.fail']);
    const body = (await response.json()) as { error: { json: { data: { code: string } } } };

    expect(response.status).toBe(400);
    expect(mocks.resolveTenantActor).not.toHaveBeenCalled();
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
    expect(body).not.toHaveProperty('result');
    expect(body.error.json.data.code).toBe('BAD_REQUEST');
  });

  it('still commits a single settings mutation', async () => {
    const response = await mutate(['aiSettings.write']);

    expect(response.status).toBe(200);
    expect(harness.outcomes).toEqual(['COMMIT']);
    expect(harness.writes).toEqual(['platform-setting']);
  });
});

/**
 * `application/jsonl` is answered with a lazy stream, so the adapter's response
 * exists before its resolvers do. Nothing could be inferred from it inside the
 * transaction callback, and the callback would resolve — and COMMIT — while the
 * resolvers were still running.
 */
/**
 * A GET batch can only run queries (`allowMethodOverride` is off), and a query's
 * result is what it read — a rollback does not unread it. One failing query must
 * therefore never blank its siblings, which is what the whole-batch rewrite did
 * to the catering Create-order dialog's customer list.
 */
describe('the server-side record of a failure', () => {
  // The errorFormatter withholds an unexpected failure's own message from a
  // production client; the route is where the original must still be recorded.
  it('logs an internal failure with its original error, cause and procedure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await mutate(['writeThenFail'])).status).toBe(500);
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        '[trpc] writeThenFail failed:',
        expect.objectContaining({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'event failed',
          cause: expect.objectContaining({ message: 'event failed' }),
        })
      );
    } finally {
      logged.mockRestore();
    }
  });

  it('records nothing for a deliberate refusal, which the caller is told in full', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await mutate(['refuse'])).status).toBe(409);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe('branch read serialization and preview snapshot', () => {
  const catalog = 'pharmacySales.counterSearch';
  const close = 'pharmacySales.closePreview';
  const shift = 'pharmacySales.shiftReport';
  const labels = 'pharmacyInventory.shelfLabels';
  const history = 'pharmacyOffline.refusedReceipts';
  const matches = 'pharmacyOffline.matchingUnpaidSales';
  const preview = 'pharmacyReports.winBackPreview';
  const previewResult = { result: { data: { json: { preview: true } } } };

  it.each([
    [`${catalog},read`, undefined],
    [`${catalog},${catalog}`, undefined],
    [`${close},${close}`, undefined],
    [`read,${shift}`, undefined],
    ['pharmacySales%2EshiftReport%2CpharmacyReports.visualChart', 'RepeatableRead'],
    ['read%2CpharmacyInventory%2EshelfLabels', undefined],
    [`${labels},${preview}`, 'RepeatableRead'],
    [`${history},${history}`, undefined],
    [`${matches},${matches}`, undefined],
    [`read,${matches}`, undefined],
    [`read,${history}`, undefined],
    [`${history},${preview}`, 'RepeatableRead'],
  ] as const)('serializes branch reads for GET batch %s', async (paths, isolation) => {
    expect((await GET(new Request(url(paths, '?batch=1')))).status).toBe(200);
    expect(harness.serializeBranchReads).toBe(true);
    expect(harness.isolationLevels).toStrictEqual([isolation]);
  });

  it('opens one repeatable-read transaction for the signed-in preview GET', async () => {
    const response = await GET(new Request(url(preview)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(previewResult);
    expect(harness.scopeTenants).toEqual([ORGANIZATION.id]);
    expect(harness.scopeActors).toEqual([SESSION.user.id]);
    expect(harness.isolationLevels).toEqual(['RepeatableRead']);
    expect(harness.serializeBranchReads).toBe(false);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });

  it('shares one snapshot when the second GET batch path is encoded', async () => {
    const response = await GET(
      new Request(url('read%2CpharmacyReports%2EwinBackPreview', '?batch=1'))
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { result: { data: { json: { read: true } } } },
      previewResult,
    ]);
    expect(harness.isolationLevels).toEqual(['RepeatableRead']);
    expect(harness.serializeBranchReads).toBe(true);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });

  it.each(['pharmacyReports.visualChart', 'read%2CpharmacyReports%2EvisualChart?batch=1'])(
    'opens a single repeatable-read snapshot for visual report GET %s',
    async (path) => {
      expect((await GET(new Request(url(path)))).status).toBe(200);
      expect(harness.scopeTenants).toEqual([ORGANIZATION.id]);
      expect(harness.scopeActors).toEqual([SESSION.user.id]);
      expect(harness.isolationLevels).toEqual(['RepeatableRead']);
      expect(harness.serializeBranchReads).toBe(false);
      expect(harness.outcomes).toEqual(['COMMIT']);
    }
  );

  it('preserves the preview in a 207 response while rolling back a failed sibling write', async () => {
    const response = await GET(new Request(url(`${preview},readThenFail`, '?batch=1')));
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject([
      previewResult,
      { error: { json: { message: 'lookup failed', data: { path: 'readThenFail' } } } },
    ]);
    expect(harness.isolationLevels).toEqual(['RepeatableRead']);
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });

  it.each([
    [catalog, 200],
    [close, 200],
    [`${shift}?batch=1`, 200],
    [`${labels}?batch=1`, 200],
    [history, 200],
    [matches, 200],
    [`read,${history}`, 404],
    ['pharmacyReports.winBackPreviewHistory', 200],
    ['read,read?batch=1', 200],
    [`read,${preview}`, 404], // A comma alone does not make a tRPC batch.
  ] as const)('keeps default isolation for GET %s', async (path, status) => {
    expect((await GET(new Request(url(path)))).status).toBe(status);
    expect(harness.isolationLevels).toStrictEqual([undefined]);
    expect(harness.serializeBranchReads).toBe(false);
  });

  it.each([
    ['write', 200],
    [preview, 405],
  ] as const)('keeps default isolation for POST %s', async (path, status) => {
    expect((await mutate([path])).status).toBe(status);
    expect(harness.isolationLevels).toStrictEqual([undefined]);
    expect(harness.serializeBranchReads).toBe(false);
  });
});

describe('a query batch with one failing query', () => {
  const getBatch = (paths: string[]) => {
    const input = Object.fromEntries(paths.map((_path, index) => [String(index), { json: null }]));
    const query = encodeURIComponent(JSON.stringify(input));
    return GET(new Request(url(paths.join(','), `?batch=1&input=${query}`)));
  };

  it('keeps every other query a result, and the failure exactly as tRPC made it', async () => {
    const response = await getBatch(['read', 'readThenFail', 'read']);

    // tRPC's own mixed-outcome status, untouched.
    expect(response.status).toBe(207);
    type Entry = {
      result?: { data: { json: unknown } };
      error?: { json: { message: string; data: { path: string } } };
    };
    const body = (await response.json()) as Entry[];
    expect(body).toHaveLength(3);
    expect(body[0].result?.data.json).toEqual({ read: true });
    expect(body[2].result?.data.json).toEqual({ read: true });
    expect(body[1].error?.json.message).toBe('lookup failed');
    expect(body[1].error?.json.data.path).toBe('readThenFail');

    // The failing query's partial write is still rolled back.
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });

  it('fulfils the healthy queries in the real client', async () => {
    const settled = await Promise.allSettled([client.query('read'), client.query('readThenFail')]);

    // One transaction proves the two queries really did share one GET request.
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: { read: true } });
    expect(settled[1].status).toBe('rejected');
    expect(reason(settled[1])?.message).toBe('lookup failed');
  });
});

describe('a single procedure', () => {
  it('returns its own failure unchanged when it is not batched', async () => {
    const response = await POST(
      new Request(url('writeThenFail'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: null }),
      })
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as {
      error: { json: { message: string; data: { code: string; path: string } } };
    };
    expect(body.error.json.message).toBe('event failed');
    expect(body.error.json.data).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      path: 'writeThenFail',
    });
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });

  it('returns a failing query unchanged', async () => {
    const response = await GET(new Request(url('readThenFail', '?input=%7B%22json%22%3Anull%7D')));

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { json: { message: string } } };
    expect(body.error.json.message).toBe('lookup failed');
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });
});

describe('streamed transports', () => {
  it('refuses a trpc-accept: application/jsonl request before any resolver runs', async () => {
    const response = await mutate(['write'], { 'trpc-accept': 'application/jsonl' });

    expect(response.status).toBe(415);
    const body = (await response.json()) as {
      error: { json: { message: string; data: { code: string } } };
    };
    expect(body.error.json.data.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(body.error.json.message).toMatch(/not supported/i);

    // The point of the guard: no transaction was opened and nothing was written.
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
  });

  it('refuses it by the accept header too, which is the other way tRPC reads it', async () => {
    const response = await mutate(['write'], { accept: 'application/json, application/jsonl' });

    expect(response.status).toBe(415);
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
  });

  it('serves an ordinary request whose accept header is not streamed', async () => {
    const response = await mutate(['write'], { accept: 'application/json' });

    expect(response.status).toBe(200);
    expect(harness.outcomes).toEqual(['COMMIT']);
    expect(harness.writes).toEqual(['requisition']);
  });
});

describe('requests that succeed', () => {
  it('commits exactly once and keeps its writes', async () => {
    const response = await mutate(['write']);

    expect(response.status).toBe(200);
    const body = (await response.json()) as [{ result: { data: { json: unknown } } }];
    expect(body[0].result.data.json).toEqual({ committed: true });
    expect(harness.outcomes).toEqual(['COMMIT']);
    expect(harness.writes).toEqual(['requisition']);
  });

  // P01: even two succeeding mutations may not share one transaction; each must
  // be sent, locked and committed on its own request.
  it('refuses a batch of two succeeding mutations and commits neither', async () => {
    const response = await mutate(['write', 'write']);

    expect(response.status).toBe(400);
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
  });

  it('commits two mutations sent on their own requests, each in its own transaction', async () => {
    const settled = await Promise.all([
      unbatchedClient.mutation('write'),
      unbatchedClient.mutation('write'),
    ]);

    expect(settled).toEqual([{ committed: true }, { committed: true }]);
    expect(harness.outcomes).toEqual(['COMMIT', 'COMMIT']);
    expect(harness.writes).toEqual(['requisition', 'requisition']);
  });

  it('fulfils a batch in the real client and keeps its writes', async () => {
    const settled = await Promise.allSettled([client.mutation('write'), client.query('read')]);

    expect(settled).toEqual([
      { status: 'fulfilled', value: { committed: true } },
      { status: 'fulfilled', value: { read: true } },
    ]);
    // A query and a mutation cannot share a batch, so this is two requests.
    expect(harness.outcomes).toEqual(['COMMIT', 'COMMIT']);
    expect(harness.writes).toEqual(['requisition']);
  });

  it('still opens the tenant scope before the router runs', async () => {
    await mutate(['write']);

    expect(harness.scopeStatements).toHaveLength(1);
    expect(harness.scopeStatements[0]).toContain('app.current_organization_id');
  });

  it('commits a read-only batch', async () => {
    const query = encodeURIComponent(JSON.stringify({ '0': { json: null } }));
    const response = await GET(new Request(url('read', `?batch=1&input=${query}`)));

    expect(response.status).toBe(200);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });

  // P01 refuses only POST batches: queries keep sharing one GET request.
  it('still serves a GET batch of several queries in one request', async () => {
    const input = { '0': { json: null }, '1': { json: null }, '2': { json: null } };
    const query = encodeURIComponent(JSON.stringify(input));
    const response = await GET(new Request(url('read,read,read', `?batch=1&input=${query}`)));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { data: { json: unknown } } }[];
    expect(body.map((entry) => entry.result.data.json)).toEqual([
      { read: true },
      { read: true },
      { read: true },
    ]);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });
});

describe('paths that never reach a transaction', () => {
  it.each([
    'pharmacySales.reopenDay',
    'pharmacyRxSoloShift.setPolicy',
    'pharmacyPharmacistCheck.setPolicy',
  ])(
    'serializes an authenticator setup refusal for %s before opening a transaction',
    async (procedure) => {
      mocks.resolveTenantActor.mockRejectedValueOnce(new ApprovalAuthenticatorSetupRequiredError());
      const response = await mutate([procedure]);
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          json: {
            message: 'Set up your authenticator app for approvals before continuing.',
            data: { code: 'FORBIDDEN' },
          },
        },
      });
      expect(mocks.requireOrganizationForRequest).not.toHaveBeenCalled();
      expect(harness.outcomes).toEqual([]);
      expect(harness.writes).toEqual([]);
    }
  );

  it('answers 401 for an unauthenticated, non-allowlisted procedure', async () => {
    mocks.resolveTenantActor.mockResolvedValue(null);

    const response = await mutate(['write']);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(harness.outcomes).toEqual([]);
    expect(harness.writes).toEqual([]);
  });

  it('still maps a tenant host failure to its own status', async () => {
    mocks.requireOrganizationForRequest.mockRejectedValue(
      new TenantHostError('Workspace is suspended.', 423)
    );

    const response = await mutate(['write']);

    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toEqual({ error: 'Workspace is suspended.' });
    expect(harness.outcomes).toEqual([]);
  });
});

// These assert route-to-scope propagation, not PostgreSQL RLS enforcement.
describe('tenant scope across aborts', () => {
  it('uses the next tenant scope after an abort and preserves its successful write', async () => {
    await mutate(['writeThenFail']);
    mocks.resolveTenantActor.mockResolvedValue({
      session: { ...SESSION, user: { ...SESSION.user, organizationId: 'org_beta' } },
      support: null,
    });
    mocks.requireOrganizationForRequest.mockResolvedValue({ ...ORGANIZATION, id: 'org_beta' });
    expect((await mutate(['write'])).status).toBe(200);
    expect(harness.scopeTenants).toEqual(['org_acme', 'org_beta']);
    expect(harness.outcomes).toEqual(['ROLLBACK', 'COMMIT']);
    expect(harness.writes).toEqual(['requisition']);
  });

  it('rejects a cross-tenant host mismatch before opening a transaction', async () => {
    mocks.requireOrganizationForRequest.mockRejectedValue(
      new TenantHostError('Tenant mismatch.', 409)
    );
    expect((await mutate(['write'])).status).toBe(409);
    expect(harness.scopeTenants).toEqual([]);
    expect(harness.writes).toEqual([]);
  });

  it('rolls back an allowlisted anonymous mutation in its resolved tenant', async () => {
    mocks.resolveTenantActor.mockResolvedValue(null);
    mocks.resolveExplicitOrganizationByHost.mockResolvedValue(ORGANIZATION);
    const response = await mutate(['passwordReset.request']);
    expect(response.status).toBe(500);
    expect(harness.scopeTenants).toEqual(['org_acme']);
    expect(harness.outcomes).toEqual(['ROLLBACK']);
    expect(harness.writes).toEqual([]);
  });
});

describe('Trello import HTTP preflight', () => {
  const path = 'trelloImport.importBoard';
  const board = { name: 'Trello board', lists: [], cards: [] };
  const input = { trelloJson: board, newProjectName: 'Imported', memberMapping: {} };

  beforeEach(() => {
    mocks.rateLimit.mockReset().mockResolvedValue({ ok: true });
  });

  function post(body: string, procedure = path) {
    return POST(
      new Request(url(procedure, '?batch=1'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    );
  }

  it.each([
    ['unsigned', 401, () => mocks.resolveTenantActor.mockResolvedValueOnce(null)],
    [
      'rate-limited',
      429,
      () => mocks.rateLimit.mockResolvedValueOnce({ ok: false, retryAfter: 42 }),
    ],
  ] as const)(
    'refuses an %s Trello import without opening its body',
    async (_label, status, reject) => {
      reject();
      const request = new Request(url(path, '?batch=1'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ '0': { json: input } }),
      });
      const reader = vi.spyOn(request.body!, 'getReader');
      const response = await POST(request);
      expect(response.status).toBe(status);
      expect(reader).not.toHaveBeenCalled();
      expect(request.bodyUsed).toBe(false);
      expect(harness.outcomes).toEqual([]);
      if (status === 401) {
        expect(mocks.rateLimit).not.toHaveBeenCalled();
      } else {
        expect(response.headers.get('retry-after')).toBe('42');
        expect(await response.json()).toMatchObject({
          error: { json: { data: { code: 'TOO_MANY_REQUESTS' } } },
        });
        expect(mocks.rateLimit).toHaveBeenCalledExactlyOnceWith(
          'trello-import:user:user_1',
          5,
          600_000
        );
        expect(mocks.resolveTenantActor.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.rateLimit.mock.invocationCallOrder[0]!
        );
      }
    }
  );

  it.each([
    ['wrong media type', 400, { 'content-type': 'text/plain' }],
    [
      'oversized declaration',
      413,
      {
        'content-type': 'application/json',
        'content-length': String(MAX_TRELLO_REQUEST_BYTES + 1),
      },
    ],
  ] as const)(
    'refuses %s before auth, throttle or body access',
    async (_label, status, headers) => {
      const request = new Request(url(path, '?batch=1'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ '0': { json: input } }),
      });
      expect((await POST(request)).status).toBe(status);
      expect(mocks.resolveTenantActor).not.toHaveBeenCalled();
      expect(mocks.rateLimit).not.toHaveBeenCalled();
      expect(request.bodyUsed).toBe(false);
      expect(harness.outcomes).toEqual([]);
    }
  );

  it('hands an exact-byte-limit request to the real tRPC adapter and transaction', async () => {
    const json = JSON.stringify({ '0': { json: input } });
    const response = await post(json.padEnd(MAX_TRELLO_REQUEST_BYTES));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ result: { data: { json: input } } }]);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });

  it('serves an import when Next binds methods through a request proxy', async () => {
    const request = new Request(url(path, '?batch=1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ '0': { json: input } }),
    });
    const proxied = new Proxy(request, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const response = await POST(proxied);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ result: { data: { json: input } } }]);
    expect(harness.outcomes).toEqual(['COMMIT']);
  });

  it('rejects actual bytes beyond the limit even without Content-Length before opening a tenant transaction', async () => {
    const json = JSON.stringify({ '0': { json: input } });
    const response = await post(json.padEnd(MAX_TRELLO_REQUEST_BYTES + 1));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { json: { message: TRELLO_LIMIT_MESSAGE } },
    });
    expect(mocks.resolveTenantActor).toHaveBeenCalledOnce();
    expect(mocks.rateLimit).toHaveBeenCalledOnce();
    expect(harness.outcomes).toEqual([]);
  });

  it.each(['', '/', '//'])(
    'rejects a nested limit across a batch with suffix %j before opening a tenant transaction',
    async (suffix) => {
      const over = {
        ...input,
        trelloJson: { ...board, cards: [{ attachments: Array(101).fill(null) }] },
      };
      const response = await post(
        JSON.stringify({ '0': { json: null }, '1': { json: over } }),
        `write,${path}${suffix}`
      );
      expect(response.status).toBe(413);
      expect(mocks.resolveTenantActor).toHaveBeenCalledOnce();
      expect(mocks.rateLimit).toHaveBeenCalledOnce();
      expect(harness.outcomes).toEqual([]);
      expect(harness.writes).toEqual([]);
    }
  );

  it('names the imported list limit before opening a tenant transaction', async () => {
    const trelloJson = {
      ...board,
      lists: Array.from({ length: 501 }, (_, id) => ({ id: String(id) })),
    };
    const response = await post(JSON.stringify({ '0': { json: { ...input, trelloJson } } }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { json: { message: expect.stringContaining('500 lists') } },
    });
    expect(mocks.resolveTenantActor).toHaveBeenCalledOnce();
    expect(mocks.rateLimit).toHaveBeenCalledOnce();
    expect(harness.outcomes).toEqual([]);
  });

  it('rejects a repeated import path in a single transaction', async () => {
    const response = await post(
      JSON.stringify({ '0': { json: input }, '1': { json: input } }),
      `${path},${path}`
    );
    expect(response.status).toBe(400);
    expect(mocks.resolveTenantActor).not.toHaveBeenCalled();
    expect(harness.outcomes).toEqual([]);
  });
});

it.each([
  ['passwordReset.request', 256 * 1024],
  ['pharmacySupplierLinks.submit', 256 * 1024],
] as const)('stops reading at the anonymous tRPC cap for %s', async (procedure, limit) => {
  mocks.resolveTenantActor.mockResolvedValue(null);
  const input = oversizedRequest(limit, {
    url: url(procedure, '?batch=1'),
    headers: { 'content-type': 'application/json' },
  });

  expect((await POST(input.request)).status).toBe(413);
  expect(input.cancelled()).toBe(true);
  expect(input.bytesRead()).toBe(limit + 16_384);
  expect(harness.scopeTenants).toEqual([]);
});

it('rejects an over-cap anonymous supplier submission declaration even with a short delivered body', async () => {
  mocks.resolveTenantActor.mockResolvedValue(null);
  const limit = 256 * 1024;
  const request = new Request(url('pharmacySupplierLinks.submit', '?batch=1'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(limit + 1),
    },
    body: '{}',
  });
  const reader = vi.spyOn(request.body!, 'getReader');

  expect((await POST(request)).status).toBe(413);
  expect(reader).not.toHaveBeenCalled();
  expect(request.bodyUsed).toBe(false);
  expect(organizationForAnonymousToken).not.toHaveBeenCalled();
});

async function issuedSupplierToken() {
  vi.stubEnv('AUTH_SECRET', 'only-for-in-process-tests');
  const { token } = await issueSupplierActionLink(
    {
      pharmacySupplierRelationship: { findFirst: async () => ({ supplierId: 'supplier' }) },
      pharmacyPurchaseOrder: {
        findFirst: async () => ({ id: 'order', supplierId: 'supplier', status: 'SENT' }),
      },
      pharmacyGoodsReceiptLine: { findMany: async () => [] },
      pharmacySupplierActionLink: { create: async () => ({}) },
    } as never,
    {
      organizationId: ORGANIZATION.id,
      branchId: 'branch',
      relationshipId: 'relationship',
      purchaseOrderId: 'order',
      actorUserId: 'buyer',
    }
  );
  return token;
}

afterEach(() => vi.unstubAllEnvs());

it('preserves shared admission for a supplier, invitation and reset after 1,000 invalid supplier iterations', async () => {
  const validSupplierToken = await issuedSupplierToken();
  const origin = new URL(ENDPOINT).origin;
  const limiter = vi.mocked(admitAnonymousRequest);
  let remaining = 3;
  limiter.mockImplementation(async () => {
    if (remaining === 0) return { ok: false, retryAfter: 60 };
    remaining--;
    return { ok: true };
  });
  mocks.resolveTenantActor.mockResolvedValue(null);
  const query = (path: string, token: string) => {
    const endpoint = new URL(url(path));
    endpoint.searchParams.set('input', JSON.stringify({ json: { token } }));
    return GET(new Request(endpoint));
  };

  try {
    for (let i = 0; i < 1_000; i++) {
      const token = ['unsigned-fixture', 'invalid.fixture.signature', ''][i % 3]!;
      const page = await query('pharmacySupplierLinks.get', token);
      expect(page.status).toBe(404);
      expect((await page.json()).error.json.message).toBe(SUPPLIER_LINK_GENERIC_MESSAGE);
      const upload = await uploadSupplierDocument(
        new Request(new URL('/api/pharmacy/supplier-documents/upload', origin), {
          method: 'POST',
          headers: {
            origin,
            [SUPPLIER_ACCESS_HEADER]: 'order-link',
            [SUPPLIER_DOCUMENT_TOKEN_HEADER]: token,
          },
        })
      );
      expect(upload.status).toBe(404);
      expect(await upload.text()).toBe(SUPPLIER_LINK_GENERIC_MESSAGE);
    }
    expect(limiter.mock.calls.length).toBe(0);
    expect(remaining).toBe(3);
    expect(organizationForAnonymousToken).not.toHaveBeenCalled();

    for (const [path, token] of [
      ['pharmacySupplierLinks.get', validSupplierToken],
      ['invitations.get', 'invitation-fixture'],
      ['passwordReset.validate', 'reset-fixture'],
    ] as const) {
      mocks.resolveOrganizationById.mockResolvedValueOnce(ORGANIZATION);
      vi.mocked(organizationForAnonymousToken).mockResolvedValueOnce(ORGANIZATION.id);
      const response = await query(path, token);
      expect(response.status).toBe(200);
      expect((await response.json()).result.data.json).toBe(true);
    }
    expect(limiter.mock.calls.map(([input]) => input.kind)).toEqual([
      'supplier-link',
      'token',
      'token',
    ]);
    expect(remaining).toBe(0);
  } finally {
    limiter.mockReset().mockResolvedValue({ ok: true });
  }
}, 15_000);

it('replays an anonymous supplier submission at exactly 256 KiB for tenant lookup and the tRPC parser', async () => {
  const payload = { token: await issuedSupplierToken(), kind: 'ACKNOWLEDGEMENT' };
  mocks.resolveTenantActor.mockResolvedValue(null);
  mocks.resolveOrganizationById.mockResolvedValueOnce(ORGANIZATION);
  vi.mocked(organizationForAnonymousToken).mockResolvedValueOnce(ORGANIZATION.id);

  const response = await POST(
    new Request(url('pharmacySupplierLinks.submit', '?batch=1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(ENDPOINT).origin },
      body: JSON.stringify({ '0': { json: payload } }).padEnd(256 * 1024),
    })
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([{ result: { data: { json: payload } } }]);
  expect(admitAnonymousRequest).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'supplier-link', token: payload.token })
  );
  expect(organizationForAnonymousToken).toHaveBeenCalledWith(payload.token);
  expect(harness.scopeTenants).toEqual([ORGANIZATION.id]);
});

it('checks the host-routed anonymous throttle before reading the body', async () => {
  mocks.resolveTenantActor.mockResolvedValue(null);
  vi.mocked(admitAnonymousRequest).mockResolvedValueOnce({ ok: false, retryAfter: 60 });
  const input = oversizedRequest(256 * 1024, {
    url: url('passwordReset.request', '?batch=1'),
    headers: { 'content-type': 'application/json' },
  });

  const response = await POST(input.request);
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('60');
  expect(input.bytesRead()).toBe(0);
  expect(mocks.resolveExplicitOrganizationByHost).not.toHaveBeenCalled();
});

it('refuses an oversized anonymous POST before a 4 MiB proxy clone could fill', async () => {
  mocks.resolveTenantActor.mockResolvedValue(null);
  const input = oversizedRequest(4 * 1024 * 1024, {
    url: url('pharmacySupplierLinks.submit', '?batch=1'),
    headers: { 'content-type': 'application/json', 'x-devfathom-request-method': 'GET' },
  });
  const response = await POST(input.request);
  expect(response.status).toBe(413);
  expect(response.headers.get('content-security-policy')).toContain("'nonce-");
  expect(input.cancelled()).toBe(true);
  expect(input.bytesRead()).toBe(256 * 1024 + 16_384);
  const actorRequest = mocks.resolveTenantActor.mock.calls[0]![0].request as Request;
  expect(actorRequest.headers.get('x-devfathom-request-method')).toBe('POST');
  expect(harness.outcomes).toEqual([]);
});

it('retains the signed-in body capacity past the new shared proxy cap', async () => {
  const response = await POST(
    new Request(url('pharmacySupplierLinks.submit', '?batch=1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(ENDPOINT).origin },
      body: JSON.stringify({ '0': { json: { synthetic: true } } }).padEnd(8 * 1024 * 1024),
    })
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([{ result: { data: { json: { synthetic: true } } } }]);
  expect(harness.outcomes).toEqual(['COMMIT']);
});

it.each([null, 'http://acme.example.com:3001', 'https://other.example'])(
  'refuses an outside supplier response from origin %s',
  async (origin) => {
    mocks.resolveTenantActor.mockResolvedValue(null);
    const response = await POST(
      new Request(url('pharmacySupplierLinks.submit', '?batch=1'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        body: JSON.stringify({ '0': { json: { token: 'supplier-link' } } }),
      })
    );
    expect(response.status).toBe(403);
    expect(organizationForAnonymousToken).not.toHaveBeenCalled();
  }
);
