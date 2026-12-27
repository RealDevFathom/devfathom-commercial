import { PostHog } from 'posthog-node';

let posthogClient: PostHog | null = null;
let hasWarnedMissingConfig = false;

/** Shared server-side client, or null when PostHog is not configured. */
export function getPostHogClient(): PostHog | null {
  const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN?.trim();
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim();

  if (!token || !host) {
    if (!hasWarnedMissingConfig && process.env.NODE_ENV !== 'production') {
      hasWarnedMissingConfig = true;
      const missing = token ? 'NEXT_PUBLIC_POSTHOG_HOST' : 'NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN';
      console.warn(
        `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
      );
    }
    return null;
  }

  // Request handlers can be torn down right after responding, so send at once and give up fast.
  // Callers still need `await posthog.flush().catch(() => {})` before returning.
  posthogClient ??= new PostHog(token, {
    host,
    flushAt: 1,
    flushInterval: 0,
    requestTimeout: 2000,
    fetchRetryCount: 0,
    enableExceptionAutocapture: true,
    // A provider error can echo the request, so AI events keep only the fact and status.
    before_send: (event) => {
      if (event?.event === '$ai_generation' && event.properties?.$ai_error) {
        event.properties.$ai_error = 'Provider call failed';
      }
      return event;
    },
  });

  return posthogClient;
}

/**
 * Capture one event and wait briefly for it to send. Never throws.
 * Without `distinctId` the event takes the identity of the surrounding `withContext`
 * (signed-in tRPC procedures); outside one it is personless.
 */
export async function captureServerEvent(
  event: string,
  properties: Record<string, unknown>,
  distinctId?: string
): Promise<void> {
  try {
    const posthog = getPostHogClient();
    if (!posthog) return;
    posthog.capture({ event, properties, ...(distinctId ? { distinctId } : {}) });
    await posthog.flush();
  } catch {
    // Analytics must never fail the app's own work.
  }
}
