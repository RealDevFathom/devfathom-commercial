import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider';
import { generateText, streamText } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAIModel } from './provider';
import { __setRouterDependenciesForTests } from './router';

const ENV = {
  NODE_ENV: 'production',
  AI_PROVIDER: 'auto',
  ANTHROPIC_API_KEY_SECRET_ID: 'a',
  OPENAI_API_KEY_SECRET_ID: 'o',
  BEDROCK_REGION: 'ap-southeast-1',
};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** Fake provider whose generate takes `delayMs` of (fake) time and honours the abort signal. */
function install(delayMs: number) {
  const calls: string[] = [];
  const recorded: unknown[] = [];
  const model = (provider: string): LanguageModelV3 =>
    ({
      specificationVersion: 'v3',
      provider,
      modelId: 'm',
      supportedUrls: {},
      doGenerate: (options: LanguageModelV3CallOptions) =>
        new Promise((resolve, reject) => {
          calls.push(provider);
          const timer = setTimeout(
            () =>
              resolve({
                content: [{ type: 'text', text: `from ${provider}` }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage,
                warnings: [],
              } as never),
            delayMs
          );
          options.abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(options.abortSignal!.reason);
          });
        }),
      doStream: (options: LanguageModelV3CallOptions) =>
        new Promise((_resolve, reject) => {
          calls.push(provider);
          options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal!.reason));
        }),
    }) as never;
  __setRouterDependenciesForTests({
    storedSettings: async () => null,
    spend: async () => 0,
    apiKey: async (p) => `key-${p}`,
    model: ({ provider }) => model(provider),
    record: async (row) => {
      recorded.push(row);
      return 0;
    },
    alert: async () => undefined,
    authAlert: async () => undefined,
    deepStrategyEnabled: async () => false,
    sleep: async () => undefined,
    random: () => 0.5,
  });
  return { calls, recorded };
}

/** AbortSignal.timeout is native and not faked; build the same thing from a fake timer. */
function callerTimeout(ms: number) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
  return controller.signal;
}

const aiModel = () => createAIModel(ENV, { feature: 'ask-fathom', organizationId: 'org-1' }).model;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  __setRouterDependenciesForTests(null);
  vi.restoreAllMocks();
});

describe('non-streaming deadline is the caller timeout', () => {
  it('lets a 60 s generate call finish under a 90 s caller timeout, with one call', async () => {
    const { calls, recorded } = install(60_000);
    const pending = generateText({
      model: aiModel(),
      prompt: 'read this invoice',
      maxRetries: 0,
      abortSignal: callerTimeout(90_000),
    });
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(pending).resolves.toMatchObject({ text: 'from anthropic' });
    expect(calls).toEqual(['anthropic']);
    expect(recorded).toHaveLength(1);
  });

  it('makes exactly one provider call when the caller timeout fires', async () => {
    const { calls } = install(120_000);
    const pending = generateText({
      model: aiModel(),
      prompt: 'read this invoice',
      maxRetries: 0,
      abortSignal: callerTimeout(30_000),
    });
    const settled = expect(pending).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(31_000);
    await settled;
    expect(calls).toEqual(['anthropic']);
  });

  it('still fails a stalled stream over at 20 s', async () => {
    const { calls } = install(1);
    const result = streamText({ model: aiModel(), prompt: 'hello', maxRetries: 0 });
    void Promise.resolve(result.text).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_001);
    await vi.advanceTimersByTimeAsync(20_001);
    expect(calls.slice(0, 3)).toEqual(['anthropic', 'anthropic', 'openai']);
  });
});
