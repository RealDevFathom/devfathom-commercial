import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3StreamPart,
} from '@ai-sdk/provider';
import { generateText, streamText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TieredAIProviderName } from './model-defaults';
import { createAIModel } from './provider';
import {
  __setRouterDependenciesForTests,
  candidateChain,
  readRoutedAvailability,
  resolveRoutingSettings,
  workloadChain,
  type RouterDependencies,
} from './router';
import type { AIRoutingMode, StoredAISettings } from './spend';
import { resolveWorkload } from './workload';

type Provider = TieredAIProviderName;

const ENV = {
  NODE_ENV: 'production',
  AI_PROVIDER: 'auto',
  ANTHROPIC_API_KEY_SECRET_ID: 'devfathom/staging/anthropic-api-key',
  OPENAI_API_KEY_SECRET_ID: 'devfathom/staging/openai-api-key',
  BEDROCK_REGION: 'ap-southeast-1',
};

const FORCES: Array<[AIRoutingMode, Provider]> = [
  ['ForceAnthropic', 'anthropic'],
  ['ForceOpenAI', 'openai'],
  ['ForceBedrock', 'bedrock'],
];

const stored = (overrides: Partial<StoredAISettings>): StoredAISettings => ({
  mode: 'Auto',
  providerOrder: [],
  fallbackEnabled: true,
  capsUsd: {},
  models: { anthropic: {}, openai: {}, bedrock: {} },
  updatedAt: new Date('2026-11-01T00:00:00Z'),
  updatedBy: 'operator-1',
  ...overrides,
});

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const down = () =>
  new APICallError({
    message: 'HTTP 503 secret-upstream-body sk-live-123',
    url: 'https://provider.invalid',
    requestBodyValues: {},
    statusCode: 503,
    responseBody: 'sk-live-123 raw upstream body',
  });

function setup(
  options: {
    down?: Provider[];
    stored?: () => StoredAISettings | null;
  } = {}
) {
  const counts: Record<Provider, number> = { anthropic: 0, openai: 0, bedrock: 0 };
  const recorded: Array<Record<string, unknown>> = [];
  const clock = { now: new Date('2026-11-02T12:00:00Z') };
  const deps: Partial<RouterDependencies> = {
    now: () => clock.now,
    storedSettings: async () => options.stored?.() ?? null,
    spend: async () => 0,
    apiKey: async (provider) => `key-${provider}`,
    model: ({ provider, modelId }) => {
      const fail = options.down?.includes(provider) ?? false;
      const model: LanguageModelV3 = {
        specificationVersion: 'v3',
        provider,
        modelId,
        supportedUrls: {},
        async doGenerate() {
          counts[provider]++;
          if (fail) throw down();
          return {
            content: [{ type: 'text', text: `answer from ${provider}` }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          } as never;
        },
        async doStream() {
          counts[provider]++;
          if (fail) throw down();
          const parts: LanguageModelV3StreamPart[] = [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: `streamed from ${provider}` },
            { type: 'text-end', id: 't' },
            { type: 'finish', usage, finishReason: { unified: 'stop', raw: 'stop' } } as never,
          ];
          return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          };
        },
      };
      return model;
    },
    record: async (row) => {
      recorded.push(row as never);
      return 0;
    },
    alert: async () => undefined,
    authAlert: async () => undefined,
    deepStrategyEnabled: async () => false,
    sleep: async () => undefined,
    random: () => 0.5,
  };
  __setRouterDependenciesForTests(deps);
  return {
    counts,
    recorded,
    advance: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
}

const model = (feature = 'ask-fathom') =>
  createAIModel(ENV, { feature, organizationId: 'org-1' }).model;
const generate = (feature?: string) =>
  generateText({ model: model(feature), prompt: 'hello', maxRetries: 0 });

afterEach(() => {
  __setRouterDependenciesForTests(null);
  vi.restoreAllMocks();
});

const quiet = () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
};

describe('a forced provider is an exclusive lock', () => {
  it.each(FORCES)('%s: the candidate list is exactly the forced provider', (mode, provider) => {
    for (const fallbackEnabled of [true, false]) {
      for (const providerOrder of [[], ['bedrock', 'openai', 'anthropic'] as Provider[]]) {
        for (const env of [{}, { AI_PROVIDER: 'auto' }, { AI_PROVIDER: 'bedrock' }]) {
          const settings = resolveRoutingSettings(
            stored({ mode, fallbackEnabled, providerOrder }),
            env
          );
          expect(candidateChain(settings, env)).toEqual([provider]);
          // Even the workload pinned to Anthropic obeys the lock.
          const weekly = resolveWorkload({
            feature: 'weekly-owner-summary',
            tier: 'standard',
            deepStrategyEnabled: false,
            env,
          });
          expect(workloadChain(settings, weekly, env)).toEqual([provider]);
        }
      }
    }
  });

  it.each(FORCES)(
    '%s: a failing forced provider fails and no other is called',
    async (mode, provider) => {
      quiet();
      const harness = setup({ down: [provider], stored: () => stored({ mode }) });
      await expect(generate()).rejects.toMatchObject({
        name: 'AIUnavailableError',
        reason: 'PROVIDERS_FAILED',
        message: expect.not.stringMatching(/sk-live|secret-upstream|raw upstream/),
      });
      for (const other of ['anthropic', 'openai', 'bedrock'] as const) {
        if (other !== provider) expect(harness.counts[other]).toBe(0);
      }
      expect(harness.counts[provider]).toBeGreaterThan(0);
      expect(harness.recorded).toEqual([]);
    }
  );

  it.each(FORCES)(
    '%s: streaming fails too, and never calls another provider',
    async (mode, provider) => {
      quiet();
      const harness = setup({ down: [provider], stored: () => stored({ mode }) });
      const errors: unknown[] = [];
      const result = streamText({
        model: model(),
        prompt: 'hello',
        maxRetries: 0,
        onError: ({ error }) => void errors.push(error),
      });
      const types: string[] = [];
      for await (const part of result.fullStream) types.push(part.type);
      expect(types).toContain('error');
      expect(types).not.toContain('finish');
      expect(errors[0]).toMatchObject({ name: 'AIUnavailableError', reason: 'PROVIDERS_FAILED' });
      for (const other of ['anthropic', 'openai', 'bedrock'] as const) {
        if (other !== provider) expect(harness.counts[other]).toBe(0);
      }
    }
  );

  it.each(FORCES)(
    '%s: a healthy forced provider answers and is the one recorded',
    async (mode, provider) => {
      const harness = setup({ stored: () => stored({ mode }) });
      await expect(generate()).resolves.toMatchObject({ text: `answer from ${provider}` });
      expect(harness.recorded.map((row) => row.provider)).toEqual([provider]);
      expect(harness.counts[provider]).toBe(1);
    }
  );

  it('an open circuit on the forced provider fails; the others are never called', async () => {
    quiet();
    const harness = setup({
      down: ['anthropic'],
      stored: () => stored({ mode: 'ForceAnthropic' }),
    });
    for (let i = 0; i < 6; i++) await generate().catch(() => undefined);
    const before = { ...harness.counts };
    await expect(generate()).rejects.toMatchObject({ reason: 'CIRCUIT_OPEN' });
    expect(harness.counts).toEqual(before);
    expect(harness.counts.openai + harness.counts.bedrock).toBe(0);
  });

  it('a forced provider that is not configured fails instead of using another', async () => {
    const harness = setup({ stored: () => stored({ mode: 'ForceBedrock' }) });
    const env = { ...ENV, BEDROCK_REGION: '' };
    await expect(
      generateText({
        model: createAIModel(env, { feature: 'ask-fathom', organizationId: 'org-1' }).model,
        prompt: 'hi',
        maxRetries: 0,
      })
    ).rejects.toMatchObject({ name: 'AIUnavailableError' });
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 0 });
  });

  it('Auto keeps falling back', async () => {
    quiet();
    const harness = setup({ down: ['anthropic'], stored: () => stored({ mode: 'Auto' }) });
    await expect(generate()).resolves.toMatchObject({ text: 'answer from openai' });
    expect(harness.counts.openai).toBe(1);
  });
});

describe('settings cache and the lock', () => {
  it('a removed Force stops applying after the 30 s window, not before', async () => {
    let row: StoredAISettings | null = stored({ mode: 'ForceOpenAI' });
    const harness = setup({ stored: () => row });
    await generate();
    expect(harness.counts).toEqual({ anthropic: 0, openai: 1, bedrock: 0 });
    row = stored({ mode: 'Auto' });
    harness.advance(29_000);
    await generate();
    expect(harness.counts.openai).toBe(2);
    harness.advance(2_000);
    await generate();
    expect(harness.counts.anthropic).toBe(1);
  });

  it('a newly set Force applies after the window, and a failed read keeps the last known Force', async () => {
    quiet();
    let row: StoredAISettings | null = stored({ mode: 'Auto' });
    let readFails = false;
    const harness = setup({
      stored: () => {
        if (readFails) throw new Error('db down');
        return row;
      },
    });
    await generate();
    expect(harness.counts.anthropic).toBe(1);
    row = stored({ mode: 'ForceOpenAI' });
    harness.advance(31_000);
    await generate();
    expect(harness.counts.openai).toBe(1);
    readFails = true;
    harness.advance(31_000);
    await generate();
    harness.advance(31_000);
    await generate();
    // Still forced: a settings outage never turns Force into Auto.
    expect(harness.counts).toEqual({ anthropic: 1, openai: 3, bedrock: 0 });
  });

  it('availability under Force looks only at the forced provider', async () => {
    setup({ down: [], stored: () => stored({ mode: 'ForceBedrock' }) });
    await expect(readRoutedAvailability({ ...ENV, BEDROCK_REGION: '' })).resolves.toMatchObject({
      available: false,
    });
  });
});
