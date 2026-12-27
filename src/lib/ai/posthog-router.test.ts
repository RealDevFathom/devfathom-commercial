import { APICallError, type LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import { generateText } from 'ai';
import { afterEach, expect, it, vi } from 'vitest';

import { createAIModel } from './provider';
import { __setRouterDependenciesForTests } from './router';

const captureAi = vi.hoisted(() => vi.fn());
vi.mock('posthog-node', () => ({
  PostHog: class {
    captureAi = captureAi;
  },
}));

afterEach(() => {
  __setRouterDependenciesForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('traces both provider attempts across failover without exposing tenant or request data', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test');
  vi.stubEnv('POSTHOG_HOST', 'https://us.i.posthog.com');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  __setRouterDependenciesForTests({
    storedSettings: async () => null,
    spend: async () => 0,
    record: async () => 0,
    alert: async () => undefined,
    authAlert: async () => undefined,
    deepStrategyEnabled: async () => false,
    apiKey: async () => 'private-key',
    model: ({ provider, modelId }) => ({
      specificationVersion: 'v3',
      provider,
      modelId,
      supportedUrls: {},
      doStream: vi.fn(),
      async doGenerate({ prompt }): Promise<LanguageModelV3GenerateResult> {
        if (provider === 'anthropic') {
          throw new APICallError({
            message: 'private-error',
            statusCode: 401,
            url: 'https://provider.invalid',
            requestBodyValues: { prompt },
          });
        }
        return {
          content: [{ type: 'text', text: 'private-answer' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 2, text: 2, reasoning: undefined },
          },
          warnings: [],
        };
      },
    }),
  });

  const { model } = createAIModel(
    {
      AI_PROVIDER: 'auto',
      ANTHROPIC_API_KEY_SECRET_ID: 'test/anthropic',
      OPENAI_API_KEY_SECRET_ID: 'test/openai',
    },
    { feature: 'ask-fathom', organizationId: 'private-tenant', branchId: 'private-branch' }
  );
  const result = await generateText({ model, prompt: 'private-prompt', maxRetries: 0 });
  expect(result.text).toBe('private-answer');

  await vi.waitFor(() => expect(captureAi).toHaveBeenCalledTimes(2));
  const [failed, succeeded] = captureAi.mock.calls.map(([event]) => event.properties);
  expect(failed).toMatchObject({
    $ai_provider: 'anthropic',
    $ai_is_error: true,
    $ai_trace_id: expect.stringMatching(/\S/),
  });
  expect(succeeded).toMatchObject({
    $ai_provider: 'openai',
    $ai_is_error: false,
    $ai_trace_id: failed.$ai_trace_id,
  });
  expect(JSON.stringify(captureAi.mock.calls)).not.toContain('private-');
});
