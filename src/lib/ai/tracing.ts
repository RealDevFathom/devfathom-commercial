import { randomUUID } from 'node:crypto';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { withTracing } from '@posthog/ai/vercel';
import type { ToolSet } from 'ai';
import { after } from 'next/server';

import { getPostHogClient } from '@/lib/posthog-server';

import { aiActor, type AIActor } from './trace-actor';

export type AITrace = AIActor & { traceId: string };

type ModelInfo = { provider: string; feature: string; organizationId?: string | null };

/** The identity of the surrounding scope, with a trace id for this turn. */
export function createAITrace(): AITrace {
  const actor = aiActor.getStore();
  return { ...actor, traceId: actor?.traceId ?? randomUUID() };
}

/** A client-supplied id, only if PostHog accepts it as a session or trace id. */
export function aiId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w~.@()!':|-]{1,128}$/.test(value) ? value : undefined;
}

function sessionProperties(trace: AITrace) {
  return {
    ...(trace.sessionId ? { $ai_session_id: trace.sessionId } : {}),
    ...(trace.browserSessionId ? { $session_id: trace.browserSessionId } : {}),
  };
}

/** Send queued events once the response has finished, without holding it up. */
function flushAfterResponse(client: NonNullable<ReturnType<typeof getPostHogClient>>) {
  try {
    after(() => client.flush().catch(() => {}));
  } catch {
    // Outside a request (a script or a job) the client sends on its own.
  }
}

/**
 * Report each call of one concrete provider model to PostHog as `$ai_generation`.
 * Returns the model untouched without a trace or without PostHog configured.
 *
 * Privacy mode is on: prompts carry prescriptions and personal data, and providers
 * are not allowed to retain them, so PostHog does not receive content either.
 */
export function traceModel<T extends LanguageModelV3>(
  model: T,
  trace: AITrace | undefined,
  info: ModelInfo
): T {
  const client = trace && getPostHogClient();
  if (!trace || !client) return model;
  try {
    const traced = withTracing(model, client, {
      ...(trace.distinctId ? { posthogDistinctId: trace.distinctId } : {}),
      posthogTraceId: trace.traceId,
      posthogPrivacyMode: true,
      posthogProviderOverride: info.provider,
      posthogProperties: {
        ...sessionProperties(trace),
        feature: info.feature,
        ...(info.organizationId ? { organization_id: info.organizationId } : {}),
      },
    });
    flushAfterResponse(client);
    return traced as T;
  } catch {
    // Analytics must never fail the model call.
    return model;
  }
}

/**
 * Report each tool run of a turn as an `$ai_span`. Arguments and results are left out,
 * for the same reason prompts are.
 */
export function traceToolSpans<TOOLS extends ToolSet>(tools: TOOLS, trace: AITrace): TOOLS {
  const client = getPostHogClient();
  if (!client) return tools;

  const span = (name: string, startedAt: number, isError: boolean) => {
    try {
      client.capture({
        ...(trace.distinctId ? { distinctId: trace.distinctId } : {}),
        event: '$ai_span',
        properties: {
          ...sessionProperties(trace),
          ...(trace.distinctId ? {} : { $process_person_profile: false }),
          $ai_trace_id: trace.traceId,
          $ai_parent_id: trace.traceId,
          $ai_span_id: randomUUID(),
          $ai_span_name: name,
          $ai_latency: (Date.now() - startedAt) / 1000,
          $ai_is_error: isError,
        },
      });
    } catch {
      // Analytics must never fail the tool.
    }
  };

  const traced: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = tool.execute as ((input: unknown, options: unknown) => unknown) | undefined;
    if (!execute) {
      traced[name] = tool;
      continue;
    }
    traced[name] = {
      ...tool,
      execute: async (input: unknown, options: unknown) => {
        const startedAt = Date.now();
        try {
          const output = await execute(input, options);
          span(name, startedAt, Boolean(output && typeof output === 'object' && 'error' in output));
          return output;
        } catch (error) {
          span(name, startedAt, true);
          throw error;
        }
      },
    };
  }
  return traced as TOOLS;
}
