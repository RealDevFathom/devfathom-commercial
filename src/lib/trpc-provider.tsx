'use client';
import { hotelGuestSearches } from '@/lib/hotel/private-queries';

import { useState } from 'react';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, httpLink, splitLink, TRPCClientError } from '@trpc/client';
import superjson from 'superjson';
import { signInRedirectPath } from '@/lib/auth/session-state';
import { trpc } from './trpc';
import { counterApprovalHeaders } from './pharmacy/counter-offline-transport';

function getBaseUrl() {
  if (typeof window !== 'undefined') return '';
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

/**
 * #16: the server ends a revoked session with UNAUTHORIZED. Without this the
 * client would sit in a shell that silently fails every request. Send the user
 * to sign in again — the accurate remedy — instead of leaving a dead workspace
 * on screen. Uses a full navigation so the stale Auth.js session cookie and all
 * cached tenant data are dropped.
 */
function redirectOnEndedSession(error: unknown) {
  if (typeof window === 'undefined') return;
  if (!(error instanceof TRPCClientError)) return;
  if (error.data?.code !== 'UNAUTHORIZED') return;
  const target = signInRedirectPath('session-ended');
  if (window.location.pathname + window.location.search === target) return;
  window.location.assign(target);
}

/**
 * WHA-1181: React Query's default retries treated an authorization answer as a
 * transient fault. A restaurant administrator with no staff profile saw the
 * notification poll fail FORBIDDEN, then be retried twice more — three
 * identical 403s in one page load, and the same on every poll after it.
 *
 * A 4xx authorization verdict is settled server state: retrying cannot change
 * it, so surface it once and let the caller render a quiet state. UNAUTHORIZED
 * is included because `redirectOnEndedSession` above already navigates away, so
 * retrying it only races the redirect. Everything else keeps the default three
 * attempts, which is what covers a genuinely flaky network.
 */
export function retryQuery(failureCount: number, error: unknown) {
  if (error instanceof TRPCClientError) {
    const code = error.data?.code;
    if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return false;
  }
  return failureCount < 3;
}

/**
 * P01: `/api/trpc` runs each request in one database transaction and refuses a POST that names
 * more than one procedure, so two mutations never share row locks, idempotency reads or an
 * audit record. Every mutation therefore goes out on its own request (`httpLink`). Queries stay
 * batched, except an `independentSection` query, which keeps its own request as before.
 *
 * The till's approval proof travels with the mutation that carries an approval, so it is
 * attached on the mutation link — the only place a mutation is sent from. Query requests,
 * batched or not, never carry it.
 */
export function trpcLinks(baseUrl: string, fetch?: typeof globalThis.fetch) {
  const url = `${baseUrl}/api/trpc`;
  return [
    splitLink({
      condition: (op) => op.type === 'mutation' || hotelGuestSearches.has(op.path),
      true: httpLink({
        methodOverride: 'POST',
        url,
        transformer: superjson,
        fetch,
        headers: ({ op }) => counterApprovalHeaders([op]),
      }),
      false: splitLink({
        condition: (op) => op.context.independentSection === true && op.type === 'query',
        true: httpLink({ url, transformer: superjson, fetch }),
        false: httpBatchLink({ url, transformer: superjson, fetch }),
      }),
    }),
  ];
}

export function TRPCProvider({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        queryCache: new QueryCache({ onError: redirectOnEndedSession }),
        mutationCache: new MutationCache({ onError: redirectOnEndedSession }),
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000,
            gcTime: 10 * 60 * 1000,
            refetchOnWindowFocus: false,
            retry: retryQuery,
          },
        },
      })
  );

  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: trpcLinks(getBaseUrl()),
    })
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}
