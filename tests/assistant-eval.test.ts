/** @vitest-environment node */
import { expect, it, vi } from 'vitest';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { runEvalTurn } from '../scripts/assistant-eval-turn';

it('exposes only entitled tools, uses the workspace locale, and attributes the answering step', async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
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
  expect(result.text).toBe('ٹھیک ہے');
});
