import { SeverityNumber, type LogAttributes } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';

/**
 * PostHog Logs export. Only lines passed to `postHogLog` leave the process: the provider is not
 * registered globally and nothing else (console included) is routed into it.
 */

function createProvider(): LoggerProvider | null {
  const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN?.trim();
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim();

  if (!token || !host) {
    if (process.env.NODE_ENV !== 'production') {
      const missing = token ? 'NEXT_PUBLIC_POSTHOG_HOST' : 'NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN';
      console.warn(
        `${missing} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missing} is configured`
      );
    }
    return null;
  }

  return new LoggerProvider({
    resource: resourceFromAttributes({
      'service.name': 'devfathom-commercial',
      'deployment.environment': process.env.NODE_ENV ?? 'development',
    }),
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({
          url: `${host.replace(/\/+$/, '')}/i/v1/logs`,
          headers: { Authorization: `Bearer ${token}` },
          timeoutMillis: 3000,
        }),
      }),
    ],
  });
}

let provider: LoggerProvider | null | undefined;

function getProvider(): LoggerProvider | null {
  if (provider === undefined) {
    try {
      provider = createProvider();
    } catch {
      provider = null;
    }
  }
  return provider;
}

/**
 * Queue one log line. Sends in the background and never throws.
 * Attributes must not carry user data, request content or secrets.
 */
export function postHogLog(
  level: 'info' | 'error',
  body: string,
  attributes: LogAttributes = {}
): void {
  try {
    getProvider()
      ?.getLogger('devfathom-commercial')
      .emit({
        body,
        severityNumber: level === 'error' ? SeverityNumber.ERROR : SeverityNumber.INFO,
        severityText: level.toUpperCase(),
        attributes,
      });
  } catch {
    // Logging must never fail the app's own work.
  }
}

/** Send what is queued. Never throws. */
export async function flushPostHogLogs(): Promise<void> {
  await provider?.forceFlush().catch(() => {});
}
