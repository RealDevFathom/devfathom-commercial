import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3StreamPart,
} from '@ai-sdk/provider';
import { generateText, streamText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TieredAIProviderName } from './model-defaults';
import {
  configuredRoutedProviders,
  createAIModel,
  readAIProviderReadiness,
  readAISelector,
} from './provider';
import {
  __setRouterDependenciesForTests,
  candidateChain,
  readForcedProvider,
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
    failureWriteFails?: boolean;
  } = {}
) {
  const counts: Record<Provider, number> = { anthropic: 0, openai: 0, bedrock: 0 };
  const recorded: Array<Record<string, unknown>> = [];
  const failures: Array<Record<string, unknown>> = [];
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
    recordForcedFailure: async (row) => {
      if (options.failureWriteFails) throw new Error('audit down');
      failures.push(row as never);
      return undefined;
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
    failures,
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
          // The weekly summary's restricted provider list also obeys the lock.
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
      // Nothing is billed, so no usage row; one failure row carries provider, mode,
      // workload, organization and kind, and nothing from the prompt or the upstream.
      expect(harness.recorded).toEqual([]);
      expect(harness.failures).toEqual([
        {
          provider,
          mode,
          feature: 'ask-fathom',
          tier: expect.any(String),
          organizationId: 'org-1',
          kind: 'UPSTREAM_ERROR',
          createdAt: expect.any(Date),
        },
      ]);
      expect(JSON.stringify(harness.failures)).not.toMatch(/sk-live|secret-upstream|hello/);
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
    expect(harness.failures.at(-1)).toMatchObject({
      provider: 'anthropic',
      kind: 'CIRCUIT_OPEN',
    });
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
    expect(harness.failures).toMatchObject([{ provider: 'bedrock', kind: 'MISCONFIGURED' }]);
  });

  it('a failure row that cannot be written never hides the unavailable error', async () => {
    quiet();
    setup({
      down: ['openai'],
      stored: () => stored({ mode: 'ForceOpenAI' }),
      failureWriteFails: true,
    });
    await expect(generate()).rejects.toMatchObject({ reason: 'PROVIDERS_FAILED' });
  });

  it('Auto keeps falling back', async () => {
    quiet();
    const harness = setup({ down: ['anthropic'], stored: () => stored({ mode: 'Auto' }) });
    await expect(generate()).resolves.toMatchObject({ text: 'answer from openai' });
    expect(harness.counts.openai).toBe(1);
    expect(harness.failures).toEqual([]);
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

  it('a first read that fails refuses AI; it reads again, and applies the policy once it recovers', async () => {
    quiet();
    let readFails = true;
    const harness = setup({
      stored: () => {
        if (readFails) throw new Error('db down');
        return stored({ mode: 'ForceOpenAI' });
      },
    });
    await expect(generate()).rejects.toMatchObject({
      name: 'AIUnavailableError',
      reason: 'SETTINGS_UNAVAILABLE',
    });
    await expect(generate()).rejects.toMatchObject({ reason: 'SETTINGS_UNAVAILABLE' });
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 0 });
    await expect(readRoutedAvailability(ENV)).resolves.toEqual({
      available: false,
      reason: 'SETTINGS_UNAVAILABLE',
    });
    readFails = false;
    // The failed read is not retried for a few seconds; after that the policy is read again.
    harness.advance(5_000);
    await expect(generate()).resolves.toMatchObject({ text: 'answer from openai' });
    expect(harness.counts).toEqual({ anthropic: 0, openai: 1, bedrock: 0 });
  });

  it('a failed read after a good one keeps applying the last known Force, then recovers', async () => {
    quiet();
    let mode: AIRoutingMode = 'ForceBedrock';
    let readFails = false;
    const harness = setup({
      stored: () => {
        if (readFails) throw new Error('db down');
        return stored({ mode });
      },
    });
    await generate();
    readFails = true;
    harness.advance(31_000);
    await expect(generate()).resolves.toMatchObject({ text: 'answer from bedrock' });
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 2 });
    readFails = false;
    mode = 'Auto';
    harness.advance(31_000);
    await generate();
    expect(harness.counts.anthropic).toBe(1);
  });

  it('availability under Force looks only at the forced provider', async () => {
    setup({ down: [], stored: () => stored({ mode: 'ForceBedrock' }) });
    await expect(readRoutedAvailability({ ...ENV, BEDROCK_REGION: '' })).resolves.toMatchObject({
      available: false,
    });
  });
});

describe('a legacy AI_PROVIDER selector and a platform Force', () => {
  const legacyEnv = {
    NODE_ENV: 'production',
    AI_PROVIDER: 'groq',
    GROQ_API_KEY: 'synthetic-key',
    AI_MODEL: 'synthetic-model',
    BEDROCK_REGION: 'ap-southeast-1',
  };

  it.each(['groq', 'google', 'vertex'])('%s still selects the legacy path', (provider) => {
    expect(readAISelector({ ...legacyEnv, AI_PROVIDER: provider })).toEqual({
      kind: 'legacy',
      provider,
    });
  });

  it('with no Force set the legacy model is called as before', async () => {
    const harness = setup({ down: [], stored: () => stored({ mode: 'Auto' }) });
    const legacy = vi.fn();
    const model = createAIModel(legacyEnv).model as LanguageModelV3;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      legacy();
      return new Response('{}', { status: 500 });
    });
    await Promise.resolve(
      model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    ).catch(() => undefined);
    spy.mockRestore();
    expect(legacy).toHaveBeenCalled();
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 0 });
  });

  it('a Force wins over the legacy selector: only the forced provider is called', async () => {
    const harness = setup({ down: [], stored: () => stored({ mode: 'ForceBedrock' }) });
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the legacy provider must not be called under Force');
    });
    const model = createAIModel(legacyEnv, { feature: 'test' }).model as LanguageModelV3;
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    spy.mockRestore();
    expect(result.content).toMatchObject([{ type: 'text', text: 'answer from bedrock' }]);
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 1 });
  });
});

describe('availability under Force ignores AI_PROVIDER_ORDER', () => {
  const orderEnv = {
    NODE_ENV: 'production',
    AI_PROVIDER: 'auto',
    AI_PROVIDER_ORDER: 'anthropic,openai',
    ANTHROPIC_API_KEY_SECRET_ID: 'a',
    BEDROCK_REGION: 'ap-southeast-1',
  };

  it('readiness and routed availability count the forced provider only', async () => {
    setup({ stored: () => stored({ mode: 'ForceBedrock' }) });
    const env = { ...orderEnv, ANTHROPIC_API_KEY_SECRET_ID: '' };
    expect(readAIProviderReadiness(env)).toMatchObject({ ready: false });
    await expect(readForcedProvider(env)).resolves.toBe('bedrock');
    expect(readAIProviderReadiness(env, 'bedrock')).toMatchObject({ ready: true });
    expect(configuredRoutedProviders(orderEnv, 'bedrock')).toEqual(['bedrock']);
    await expect(readRoutedAvailability(env)).resolves.toEqual({ available: true });
  });

  it('a forced provider that is not configured is unavailable even when others are', async () => {
    setup({ stored: () => stored({ mode: 'ForceOpenAI' }) });
    expect(configuredRoutedProviders(orderEnv, 'openai')).toEqual([]);
    await expect(readRoutedAvailability(orderEnv)).resolves.toMatchObject({ available: false });
  });
});

describe('AI6: an unreadable Force setting never falls open on the legacy selector', () => {
  const legacyEnv = {
    NODE_ENV: 'production',
    AI_PROVIDER: 'groq',
    GROQ_API_KEY: 'test-key',
    AI_MODEL: 'test-model',
    BEDROCK_REGION: 'ap-southeast-1',
  };
  const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }];
  const callLegacy = async () => {
    const legacy = vi.fn();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      legacy();
      return new Response('{}', { status: 500 });
    });
    const model = createAIModel(legacyEnv, { feature: 'test' }).model as LanguageModelV3;
    const outcome = await model.doGenerate({ prompt }).then(
      () => null,
      (error: unknown) => error
    );
    spy.mockRestore();
    return { outcome, legacyCalls: legacy.mock.calls.length };
  };

  it('a read that fails after a good Force read keeps applying that Force', async () => {
    quiet();
    let readFails = false;
    const harness = setup({
      stored: () => {
        if (readFails) throw new Error('db down');
        return stored({ mode: 'ForceBedrock' });
      },
    });
    await expect(readForcedProvider(legacyEnv)).resolves.toBe('bedrock');
    readFails = true;
    harness.advance(31_000);
    await expect(readForcedProvider(legacyEnv)).resolves.toBe('bedrock');
    const { outcome, legacyCalls } = await callLegacy();
    expect(outcome).toBeNull();
    expect(legacyCalls).toBe(0);
    expect(harness.counts.bedrock).toBe(1);
  });

  it('a read that has never succeeded fails closed: no provider is invoked', async () => {
    quiet();
    const harness = setup({
      stored: () => {
        throw new Error('db down');
      },
    });
    await expect(readForcedProvider(legacyEnv)).rejects.toMatchObject({
      name: 'AIUnavailableError',
      reason: 'SETTINGS_UNAVAILABLE',
    });
    const { outcome, legacyCalls } = await callLegacy();
    expect(outcome).toMatchObject({ name: 'AIUnavailableError', reason: 'SETTINGS_UNAVAILABLE' });
    expect(legacyCalls).toBe(0);
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 0 });
  });

  it('a successful read of nothing forced keeps the legacy provider', async () => {
    const harness = setup({ stored: () => stored({ mode: 'Auto' }) });
    await expect(readForcedProvider(legacyEnv)).resolves.toBeNull();
    const { legacyCalls } = await callLegacy();
    expect(legacyCalls).toBeGreaterThan(0);
    expect(harness.counts).toEqual({ anthropic: 0, openai: 0, bedrock: 0 });
  });

  it('the last good value expires after the staleness bound, then the call fails closed', async () => {
    quiet();
    let readFails = false;
    const harness = setup({
      stored: () => {
        if (readFails) throw new Error('db down');
        return stored({ mode: 'ForceBedrock' });
      },
    });
    await expect(readForcedProvider(legacyEnv)).resolves.toBe('bedrock');
    readFails = true;
    harness.advance(4 * 60_000);
    await expect(readForcedProvider(legacyEnv)).resolves.toBe('bedrock');
    harness.advance(2 * 60_000);
    await expect(readForcedProvider(legacyEnv)).rejects.toMatchObject({
      reason: 'SETTINGS_UNAVAILABLE',
    });
    const { legacyCalls } = await callLegacy();
    expect(legacyCalls).toBe(0);
  });

  it('logs the failure once per interval, without the error message', async () => {
    quiet();
    const harness = setup({
      stored: () => {
        throw new Error('postgres://user:secret@host/db');
      },
    });
    for (let i = 0; i < 3; i++) await readForcedProvider(legacyEnv).catch(() => undefined);
    const logged = vi
      .mocked(console.error)
      .mock.calls.filter((c) => /could not read/.test(String(c[0])));
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain('secret');
    harness.advance(61_000);
    await readForcedProvider(legacyEnv).catch(() => undefined);
    expect(
      vi.mocked(console.error).mock.calls.filter((c) => /could not read/.test(String(c[0])))
    ).toHaveLength(2);
  });
});
