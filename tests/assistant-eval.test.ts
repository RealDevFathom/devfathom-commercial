/** @vitest-environment node */
import { expect, it, vi } from 'vitest';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { runEvalTurn } from '../scripts/assistant-eval-turn';

it('exposes only entitled tools, uses the workspace locale, and attributes the answering step', async () => {
  const model: MockLanguageModelV3 = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'earlier' },
        { type: 'text-delta', id: 'earlier', delta: 'پہلے۔ ' },
        { type: 'text-end', id: 'earlier' },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'ٹھیک ہے' },
        { type: 'text-end', id: 't' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          providerMetadata: {
            devfathomRouting: { provider: 'openai', modelId: 'fixture-fallback' },
          },
          usage: {
            inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
        },
      ]),
    }),
  });
  const select = vi.fn(() => ({ model, provider: 'auto' as const, modelId: 'auto:standard' }));
  const result = await runEvalTurn({
    prompt: 'list clients',
    ctx: {
      organizationId: 'fixture-org',
      userId: 'fixture-employee',
      role: 'EMPLOYEE',
      vertical: 'AGENCY',
      enabledModules: ['clients'],
      locale: 'ur-PK',
      timeZone: 'Asia/Karachi',
    },
    select,
  });
  const options = model.doStreamCalls[0]!;
  const names = options.tools?.map((tool) => tool.name);
  expect(names).toContain('listClients');
  expect(names).not.toContain('createClient');
  expect(options.prompt[0]?.content).toContain(
    'Only these tools are exposed for this request: ' + names?.join(', ')
  );
  expect(options.prompt[0]?.content).toContain('workspace’s language is Urdu');
  expect(options.prompt[0]?.content).toContain('Asia/Karachi');
  expect(select).toHaveBeenCalledWith(
    expect.objectContaining({ turn: expect.objectContaining({ maxModelCalls: 4 }) })
  );
  expect(result.answerer).toEqual({ provider: 'openai', modelId: 'fixture-fallback' });
  expect(result.text).toBe('پہلے۔ ٹھیک ہے');
});
it('counts the six-tool limit as a failed tool result and stops the model after four steps', async () => {
  const model: MockLanguageModelV3 = new MockLanguageModelV3({
    doStream: async () => {
      const calls = Array.from({ length: 3 }, (_, i) => ({
        type: 'tool-call' as const,
        toolCallId: 'tool-' + model.doStreamCalls.length + '-' + i,
        toolName: 'listClients',
        input: '{}',
      }));
      return {
        stream: convertArrayToReadableStream([
          ...calls,
          {
            type: 'finish' as const,
            finishReason: { unified: 'tool-calls' as const, raw: undefined },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });
  const executeFixture = vi.fn(() => []);
  const result = await runEvalTurn({
    prompt: 'List clients',
    ctx: {
      organizationId: 'fixture-org',
      userId: 'fixture-employee',
      role: 'EMPLOYEE',
      vertical: 'AGENCY',
      enabledModules: ['clients'],
      locale: 'en',
      timeZone: 'UTC',
    },
    select: () => ({ model, provider: 'openai', modelId: 'synthetic' }),
    executeFixture,
  });
  expect(model.doStreamCalls).toHaveLength(4);
  expect(executeFixture).toHaveBeenCalledTimes(6);
  expect(result.hadError).toBe(true);
});
