import type { Instrumentation } from 'next';

/**
 * Next.js server startup hook.
 *
 * Production refuses to serve when the database role can bypass row level
 * security, when no trusted-proxy setting is configured, or when neither
 * rate-limit HMAC secret nor `AUTH_SECRET` is set. `next build` skips the checks.
 *
 * `next start` catches a thrown `register()` and keeps listening, so a failed
 * check exits the process.
 */
export async function register() {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  // Creating the client starts capture of uncaught exceptions and unhandled rejections.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { getPostHogClient } = await import('@/lib/posthog-server');
    getPostHogClient();

    // Queued and sent in the background, so boot never waits on PostHog.
    const { postHogLog } = await import('@/lib/posthog-logs');
    postHogLog('info', 'Next.js server starting');
  }

  if (process.env.NODE_ENV !== 'production') return;

  // Keep the import inside a positive runtime branch so Next can eliminate
  // the Node-only dependency graph from its Edge compilation.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertProductionStartup } = await import('./instrumentation-node');
    await assertProductionStartup();
  }
}

/** Reports errors thrown by Server Components, Route Handlers and Server Actions to PostHog. */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { getPostHogClient } = await import('@/lib/posthog-server');
    const distinctId = request.headers['x-posthog-distinct-id'];
    const sessionId = request.headers['x-posthog-session-id'];

    await getPostHogClient()
      ?.captureExceptionImmediate(error, {
        distinctId: typeof distinctId === 'string' ? distinctId : undefined,
        properties: {
          ...(typeof sessionId === 'string' && { $session_id: sessionId }),
          // The route pattern, not the request path: some paths carry bearer tokens.
          route_path: context.routePath,
          route_type: context.routeType,
        },
      })
      .catch(() => {});
  }
};
