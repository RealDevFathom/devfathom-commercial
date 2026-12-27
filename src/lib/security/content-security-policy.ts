const ablyOrigins =
  'https://*.ably.io https://*.ably-realtime.com https://*.ably.net ' +
  'wss://*.ably.io wss://*.ably-realtime.com wss://*.ably.net';

// PostHog serves ingestion, config and lazy-loaded SDK bundles from its subdomains.
const posthogOrigins = 'https://*.posthog.com';

function liveKitConnectSrc(): string {
  // Invalid configuration fails closed instead of widening connect-src.
  const value = process.env.NEXT_PUBLIC_LIVEKIT_URL;
  if (!value) return '';
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

/** Build the request-specific policy consumed by Next.js to nonce its scripts. */
export function contentSecurityPolicy(nonce: string): string {
  const scriptSrc = `script-src 'self' 'nonce-${nonce}'${
    process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"
  } ${posthogOrigins}`;

  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    `connect-src 'self' ${ablyOrigins} ${posthogOrigins} ${liveKitConnectSrc()}`,
    // Session replay compresses in a blob worker; 'self' keeps the app's service workers.
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ]
    .join('; ')
    .replace(/\s+/g, ' ')
    .trim();
}
