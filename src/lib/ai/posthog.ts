import 'server-only';

import { randomUUID, type UUID } from 'node:crypto';
import type {
  LanguageModelV3,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from '@ai-sdk/provider';
import { PostHog } from 'posthog-node';

import { DEFAULT_MODEL_PRICES_USD_PER_MTOK } from './model-defaults';
import type { AIProviderName } from './provider';

// Arbitrary deployment names (including fine-tune IDs) can identify a customer.
const publicModels = new Set([
  ...Object.keys(DEFAULT_MODEL_PRICES_USD_PER_MTOK),
  'openai:gpt-4o-mini',
  'groq:openai/gpt-oss-120b',
  'groq:openai/gpt-oss-20b',
  'google:gemini-2.5-flash',
  'google:gemini-2.5-pro',
  'vertex:gemini-2.5-flash',
  'vertex:gemini-2.5-pro',
]);

let client: PostHog | undefined;
let warned = false;

function getClient() {
  if (process.env.NODE_ENV === 'test') return;
  const token = process.env.POSTHOG_PROJECT_TOKEN?.trim();
  const host = process.env.POSTHOG_HOST?.trim();
  if (!token || (host !== 'https://us.i.posthog.com' && host !== 'https://eu.i.posthog.com')) {
    if (!warned && process.env.NODE_ENV === 'development') {
      const variable = !token ? 'POSTHOG_PROJECT_TOKEN' : 'POSTHOG_HOST';
      console.warn(
        `${variable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${variable} is configured.`
      );
      warned = true;
    }
    return;
  }
  try {
    // Long-lived Next server. The SDK batches events outside the request path.
    return (client ??= new PostHog(token, {
      host,
      disableGeoip: true,
      enableExceptionAutocapture: false,
      captureAiMaxQueueSize: 500,
      captureAiRequestTimeoutMs: 5000,
    }));
  } catch {
    return;
  }
}

function isTokenCount(n: number | undefined): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

type Failure = 'provider_error' | 'aborted' | 'cancelled' | 'incomplete_stream';
type Provider = Exclude<AIProviderName, 'auto'>;

/** Observe the actual provider attempt, before any failover, buffering or replay. */
export function observeProvider(
  model: LanguageModelV3,
  provider: Provider,
  traceId?: UUID
): LanguageModelV3 {
  const posthog = getClient();
  if (!posthog) return model;

  const begin = (streaming: boolean, signal?: AbortSignal) => {
    const start = performance.now();
    let finished = false;
    const abort = () => finish(undefined, 'aborted');
    const finish = (usage?: LanguageModelV3Usage, failure?: Failure) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      try {
        // Explicit allowlist. Never serialize call options, responses, metadata or errors.
        const id = traceId ?? randomUUID();
        const modelId = publicModels.has(`${provider}:${model.modelId}`) ? model.modelId : 'custom';
        const input = usage?.inputTokens.total;
        const output = usage?.outputTokens.total;
        posthog.captureAi({
          distinctId: id,
          event: '$ai_generation',
          properties: {
            $process_person_profile: false,
            $ai_trace_id: id,
            $ai_span_id: randomUUID(),
            $ai_provider: provider,
            $ai_model: modelId,
            $ai_stream: streaming,
            $ai_latency: (performance.now() - start) / 1000,
            $ai_is_error: Boolean(failure),
            ...(failure && { $ai_error: failure }),
            ...(isTokenCount(input) && { $ai_input_tokens: input }),
            ...(isTokenCount(output) && { $ai_output_tokens: output }),
          },
        });
      } catch {
        // A telemetry failure must never trigger provider retries or change billing.
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    return finish;
  };

  return {
    specificationVersion: 'v3',
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    async doGenerate(options) {
      const finish = begin(false, options.abortSignal);
      try {
        const result = await model.doGenerate(options);
        finish(
          result.usage,
          result.finishReason.unified === 'error' ? 'provider_error' : undefined
        );
        return result;
      } catch (error) {
        finish(undefined, 'provider_error');
        throw error;
      }
    },
    async doStream(options) {
      const finish = begin(true, options.abortSignal);
      try {
        const result = await model.doStream(options);
        const reader = result.stream.getReader();
        // Keep pull-based backpressure and forward cancellation to the provider.
        const stream = new ReadableStream<LanguageModelV3StreamPart>(
          {
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  finish(undefined, 'incomplete_stream');
                  controller.close();
                  return;
                }
                if (value.type === 'error') finish(undefined, 'provider_error');
                if (value.type === 'finish') {
                  finish(
                    value.usage,
                    value.finishReason.unified === 'error' ? 'provider_error' : undefined
                  );
                }
                controller.enqueue(value);
              } catch (error) {
                finish(undefined, 'provider_error');
                controller.error(error);
              }
            },
            cancel(reason) {
              finish(undefined, 'cancelled');
              return reader.cancel(reason);
            },
          },
          { highWaterMark: 0 }
        );
        return { ...result, stream };
      } catch (error) {
        finish(undefined, 'provider_error');
        throw error;
      }
    },
  };
}
