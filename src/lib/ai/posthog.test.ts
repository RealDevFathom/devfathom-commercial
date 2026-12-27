import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider';
import { convertArrayToReadableStream, convertReadableStreamToArray } from 'ai/test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { observeProvider } from './posthog';

const captureAi = vi.hoisted(() => vi.fn());
vi.mock('posthog-node', () => ({
  PostHog: class {
    captureAi = captureAi;
  },
}));

const options: LanguageModelV3CallOptions = {
  prompt: [{ role: 'system', content: 'private-prompt' }],
  headers: { authorization: 'private-key' },
};
const result: LanguageModelV3GenerateResult = {
  content: [{ type: 'text', text: 'private-answer' }],
  finishReason: { unified: 'stop', raw: 'stop' },
  usage: {
    inputTokens: { total: 7, noCache: 5, cacheRead: 2, cacheWrite: undefined },
    outputTokens: { total: 3, text: 2, reasoning: 1 },
  },
  warnings: [],
};

function stubModel(overrides: Partial<LanguageModelV3> = {}): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'openai',
    modelId: 'gpt-4o-mini',
    supportedUrls: {},
    doGenerate: async () => result,
    doStream: async () => {
      throw new Error('Unexpected stream');
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test');
  vi.stubEnv('POSTHOG_HOST', 'https://us.i.posthog.com');
  captureAi.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectGeneration(properties: Record<string, unknown>) {
  expect(captureAi).toHaveBeenCalledTimes(1);
  expect(captureAi.mock.calls[0][0]).toMatchObject({
    event: '$ai_generation',
    properties: {
      $process_person_profile: false,
      $ai_span_id: expect.stringMatching(/\S/),
      $ai_provider: 'openai',
      $ai_trace_id: expect.stringMatching(/\S/),
      $ai_latency: expect.any(Number),
      ...properties,
    },
  });
  const [{ distinctId, properties: captured }] = captureAi.mock.calls[0];
  expect(distinctId).toBe(captured.$ai_trace_id);
  expect(captured.$ai_span_id).not.toBe(captured.$ai_trace_id);
  expect(JSON.stringify(captureAi.mock.calls)).not.toContain('private-');
}

it('leaves the model untouched without a project token', () => {
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', undefined);
  const model = stubModel();
  expect(observeProvider(model, 'openai')).toBe(model);
  expect(captureAi).not.toHaveBeenCalled();
});

it('forwards every chunk and records the final usage once', async () => {
  const chunks: LanguageModelV3StreamPart[] = [
    { type: 'text-delta', id: 'private-id', delta: 'private-answer' },
    { type: 'finish', usage: result.usage, finishReason: result.finishReason },
  ];
  const model = stubModel({
    modelId: 'gpt-4o-mini',
    doStream: async () => ({ stream: convertArrayToReadableStream(chunks) }),
  });
  const { stream } = await observeProvider(
    model,
    'openai',
    '1d1c4ada-d8c3-4fa8-b9c2-efda87a54ea2'
  ).doStream(options);
  expect(await convertReadableStreamToArray(stream)).toEqual(chunks);
  expectGeneration({
    $ai_trace_id: '1d1c4ada-d8c3-4fa8-b9c2-efda87a54ea2',
    $ai_model: model.modelId,
    $ai_stream: true,
    $ai_is_error: false,
    $ai_input_tokens: 7,
    $ai_output_tokens: 3,
  });
});

it('propagates cancellation to the provider and records it once', async () => {
  const cancel = vi.fn();
  const model = stubModel({ doStream: async () => ({ stream: new ReadableStream({ cancel }) }) });
  const { stream } = await observeProvider(model, 'openai').doStream(options);
  await stream.cancel('private-reason');
  expect(cancel).toHaveBeenCalledWith('private-reason');
  expectGeneration({ $ai_stream: true, $ai_is_error: true, $ai_error: 'cancelled' });
});

it('records an abort only once even when the stream is subsequently cancelled', async () => {
  const controller = new AbortController();
  const model = stubModel({ doStream: async () => ({ stream: new ReadableStream() }) });
  const { stream } = await observeProvider(model, 'openai').doStream({
    ...options,
    abortSignal: controller.signal,
  });
  controller.abort('private-abort');
  await stream.cancel();
  expectGeneration({ $ai_stream: true, $ai_is_error: true, $ai_error: 'aborted' });
});

it('preserves the original provider exception without sending its message', async () => {
  const error = new Error('private-error');
  const model = stubModel({
    doGenerate: async () => {
      throw error;
    },
  });
  await expect(observeProvider(model, 'openai').doGenerate(options)).rejects.toBe(error);
  expectGeneration({ $ai_stream: false, $ai_is_error: true });
});

it('returns the provider result even when capture throws', async () => {
  captureAi.mockImplementationOnce(() => {
    throw new Error('capture failed');
  });
  const model = stubModel();
  await expect(observeProvider(model, 'openai').doGenerate(options)).resolves.toEqual(result);
  expectGeneration({ $ai_stream: false, $ai_is_error: false });
});

it('omits invalid token totals', async () => {
  const usage = {
    inputTokens: { ...result.usage.inputTokens, total: -1 },
    outputTokens: { ...result.usage.outputTokens, total: Infinity },
  };
  const model = stubModel({ doGenerate: async () => ({ ...result, usage }) });
  await observeProvider(model, 'openai').doGenerate(options);
  expectGeneration({ $ai_is_error: false });
  const { properties } = captureAi.mock.calls[0][0];
  expect(properties.$ai_input_tokens).toBeUndefined();
  expect(properties.$ai_output_tokens).toBeUndefined();
});

it('keeps private deployment names out of the event', async () => {
  const model = stubModel({ modelId: 'private-clinic-1' });
  await observeProvider(model, 'openai').doGenerate(options);
  expectGeneration({ $ai_model: 'custom' });
});

it('never sends test traffic even if project variables are configured', () => {
  vi.stubEnv('NODE_ENV', 'test');
  const model = stubModel();
  expect(observeProvider(model, 'openai')).toBe(model);
});
