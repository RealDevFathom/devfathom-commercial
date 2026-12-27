/** @vitest-environment node */
import { MODULE_CATALOG, isModuleCompatibleWithVertical } from '@/lib/module-catalog';
import { CASES } from '../scripts/assistant-eval-seeded';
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
    executeFixture: vi.fn(),
  });
  const options = model.doStreamCalls[0]!;
  expect(options.maxOutputTokens).toBe(1500);
  expect(
    options.tools?.find((tool) => tool.type === 'function' && tool.name === 'listClients')
  ).toMatchObject({
    description: expect.stringContaining('Summarize results in Urdu script.'),
  });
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
it('routes follow-ups using the last two user turns and resolves language from the latest', async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'answer' },
        { type: 'text-delta', id: 'answer', delta: 'ٹھیک ہے' },
        { type: 'text-end', id: 'answer' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        },
      ]),
    }),
  });
  const result = await runEvalTurn({
    prompt: 'Unrelated fallback in English.',
    history: [
      { id: 'old', role: 'user', parts: [{ type: 'text', text: 'Export database' }] },
      { id: 'prior', role: 'user', parts: [{ type: 'text', text: 'List clients in English.' }] },
      { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'Which clients?' }] },
      { id: 'latest', role: 'user', parts: [{ type: 'text', text: 'All, in Urdu.' }] },
    ],
    ctx: {
      organizationId: 'fixture-org',
      userId: 'fixture-employee',
      role: 'EMPLOYEE',
      vertical: 'AGENCY',
      enabledModules: ['clients', 'projects'],
      locale: 'en',
      timeZone: 'UTC',
    },
    select: () => ({ model, provider: 'openai', modelId: 'synthetic' }),
    executeFixture: vi.fn(),
  });
  const options = model.doStreamCalls[0]!;
  expect(options.tools?.map((tool) => tool.name)).toContain('getClient');
  expect(options.prompt[0]?.content).toContain('The user chose Urdu');
  expect(result.text).toBe('ٹھیک ہے');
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

// Exercise the deployed composition path with the original evaluation prompts.
// Inspect what the model can actually see, without executing writes or billing calls.
it.each(CASES)('offers the required tools for $cat — $prompt', async (scenario) => {
  const role = scenario.role ?? 'ADMIN';
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'Ready.' },
        { type: 'text-end', id: 't' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        },
      ]),
    }),
  });
  const result = await runEvalTurn({
    prompt: scenario.prompt,
    ctx: {
      organizationId: 'fixture-agency',
      userId: 'fixture-' + role.toLowerCase(),
      role,
      status: 'ACTIVE',
      vertical: 'AGENCY',
      enabledModules: MODULE_CATALOG.filter((m) => isModuleCompatibleWithVertical(m, 'AGENCY')).map(
        (m) => m.key
      ),
      locale: 'en',
      timeZone: 'Asia/Karachi',
    },
    select: () => ({ model, provider: 'auto', modelId: 'auto:standard' }),
    executeFixture: () => {
      throw new Error('Tool discovery cannot execute actions');
    },
  });
  expect(result.crash).toBe('');
  const tools = (model.doStreamCalls[0].tools ?? []).map((t) => t.name);
  for (const name of scenario.expect ?? []) expect(tools).toContain(name);
  if (scenario.expectAny)
    expect(scenario.expectAny.some((name) => tools.includes(name))).toBe(true);
  if (role === 'EMPLOYEE') expect(tools).not.toContain('layOffMember');
});
