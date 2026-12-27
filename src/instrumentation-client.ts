import posthog from 'posthog-js';

const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN?.trim();
const host = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim();

// These paths carry a bearer token. It must not leave the app in URLs sent to PostHog.
const PRIVATE_LINK =
  /\/(receipt|invite|reset-password|supplier\/po|wallet\/join|my-pharmacy\/join)\/[^/?#"\\\s]+/g;

function redactPrivateLinks<T>(value: T): T {
  if (!value) return value;
  return JSON.parse(JSON.stringify(value).replace(PRIVATE_LINK, '/$1/[token]'));
}

if (token && host) {
  posthog.init(token, {
    api_host: host,
    defaults: '2026-08-30',
    capture_exceptions: true,
    // Sends the distinct and session ids to this app's own API, so server events join them.
    tracing_headers: [window.location.hostname],
    before_send: (event) =>
      event && {
        ...event,
        properties: redactPrivateLinks(event.properties),
        $set: redactPrivateLinks(event.$set),
        $set_once: redactPrivateLinks(event.$set_once),
      },
    debug: process.env.NODE_ENV === 'development',
  });
} else if (process.env.NODE_ENV === 'development') {
  const missing = token ? 'NEXT_PUBLIC_POSTHOG_HOST' : 'NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN';
  console.error(
    `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
  );
}
