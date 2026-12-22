/** @vitest-environment node */
import { createHash } from 'node:crypto';
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider';
import { convertArrayToReadableStream } from 'ai/test';
import { afterEach, expect, it, vi } from 'vitest';
import { createAIModel } from '@/lib/ai/provider';
import { __setRouterDependenciesForTests } from '@/lib/ai/router';
import { generateGrowthRecommendations } from '@/lib/ai/growth-recommendations';
import { candidates, profiles, type CaseId } from '../scripts/assistant-benchmark-budget';
import { benchmarkCases, ReportLanguageRejected } from '../scripts/assistant-benchmark-cases';
import { summarizeCases, type MeasuredCase } from '../scripts/assistant-benchmark-results';
import { chatReplies, structuredReplies } from './fixtures/assistant-benchmark/mock-responses';

afterEach(() => {
  __setRouterDependenciesForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
};
type Scenario = (typeof benchmarkCases)[number];

async function measure(
  scenario: Scenario,
  candidate: string,
  prompts: string[],
  wrongOutput?: unknown
) {
  vi.stubEnv('AI_PROVIDER', 'openai');
  vi.stubEnv('AI_PROVIDER_ORDER', 'openai');
  vi.stubEnv('OPENAI_API_KEY_SECRET_ID', 'synthetic-reference');
  vi.stubEnv('AI_OPENAI_MODEL_STANDARD', candidate);
  vi.stubEnv('AI_OPENAI_MODEL_DEEP', candidate);
  vi.stubEnv('AF_HAIKU_LOOKUPS', 'false');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Offline benchmark attempted network access');
    })
  );
  let index = 0;
  const steps: MeasuredCase['steps'] = [];
  let tokens = 0;
  const capture = (options: LanguageModelV3CallOptions) => {
    expect(options.maxOutputTokens).toBe(profiles[scenario.id as CaseId].output);
    // Approval identifiers and signatures are unique per case. The system prompt,
    // user text/files, tools, response schema and cap must match across candidates.
    prompts.push(
      createHash('sha256')
        .update(
          JSON.stringify({
            prompt: options.prompt.filter((p) => p.role === 'system' || p.role === 'user'),
            tools: options.tools,
            schema: options.responseFormat,
            limit: options.maxOutputTokens,
          })
        )
        .digest('hex')
    );
  };
  __setRouterDependenciesForTests({
    storedSettings: async () => null,
    spend: async () => 0,
    deepStrategyEnabled: async () => false,
    apiKey: async () => 'synthetic-unused',
    alert: async () => {},
    authAlert: async () => {},
    record: async (row) => {
      steps.push({ provider: row.provider, modelId: row.model });
      tokens += row.inputTokens + row.outputTokens;
    },
    model: ({ provider, modelId }) => ({
      specificationVersion: 'v3',
      supportedUrls: {},
      provider,
      modelId,
      doStream: async (options) => {
        capture(options);
        const next = chatReplies[scenario.id]?.[index++];
        if (!next) throw new Error('Unexpected assistant step');
        const parts: LanguageModelV3StreamPart[] =
          'tool' in next
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'fixture-call-' + index,
                  toolName: next.tool,
                  input: JSON.stringify(next.input),
                },
              ]
            : [
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: next.text },
                { type: 'text-end', id: 't' },
              ];
        return {
          stream: convertArrayToReadableStream([
            ...parts,
            {
              type: 'finish',
              finishReason: { unified: 'tool' in next ? 'tool-calls' : 'stop', raw: undefined },
              usage,
            },
          ]),
        };
      },
      doGenerate: async (options) => {
        capture(options);
        if (scenario.id === 'pack') expect(options.maxOutputTokens).toBe(300);
        if (scenario.id !== 'growth') {
          const user = options.prompt.find((m) => m.role === 'user');
          expect(
            user?.content.some(
              (p) =>
                p.type === 'file' && p.mediaType === 'image/jpeg' && p.data instanceof Uint8Array
            )
          ).toBe(true);
        }
        return {
          content: [
            { type: 'text', text: JSON.stringify(wrongOutput ?? structuredReplies[scenario.id]) },
          ],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        };
      },
    }),
  });
  const start = performance.now();
  let error: unknown;
  try {
    await scenario.run(
      (options) => createAIModel(process.env, options),
      generateGrowthRecommendations
    );
  } catch (e) {
    error = e;
  }
  const row: MeasuredCase = {
    id: scenario.id,
    candidate: { provider: 'openai', modelId: candidate },
    answerer: steps.at(-1) ?? null,
    steps,
    elapsedMs: performance.now() - start,
    passed: !error,
    ...(error instanceof ReportLanguageRejected ? { failure: 'ASSISTANT_LANGUAGE_REJECTED' } : {}),
    costUsd: 0,
  };
  return { row, error, tokens };
}

it('runs each synthetic case through both candidate configurations with identical prompts', async () => {
  const expected = [
    'two-tool-read',
    'ambiguous-name',
    'denied-write',
    'approved-write',
    'report-en',
    'report-ur',
    'report-roman-ur',
    'menu',
    'pack',
    'prescription',
    'invoice',
    'growth',
  ];
  expect(benchmarkCases.map((c) => c.id)).toEqual(expected);
  // The production system prompt includes today's business date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-04T12:00:00Z'));
  const baseline = new Map<string, string[]>();
  for (const modelId of candidates) {
    const rows: MeasuredCase[] = [];
    for (const scenario of benchmarkCases) {
      const prompts: string[] = [];
      const { row, error, tokens } = await measure(scenario, modelId, prompts);
      expect.soft(error, modelId + ' ' + scenario.id).toBeUndefined();
      expect.soft(row.answerer).toEqual({ provider: 'openai', modelId });
      expect.soft(tokens).toBeGreaterThan(0);
      if (baseline.has(row.id))
        expect(prompts, `Prompt fingerprint mismatch for ${row.id}`).toEqual(baseline.get(row.id));
      else baseline.set(row.id, prompts);
      rows.push(row);
    }
    if (process.env.ASSISTANT_EVAL_MOCK_REPORT === '1') {
      console.log(
        JSON.stringify({
          mode: 'synthetic mock',
          candidate: modelId,
          cases: rows,
          summary: summarizeCases(rows),
        })
      );
    }
    expect(summarizeCases(rows)).toMatchObject({
      successes: 12,
      total: 12,
      fallbackRate: 0,
      costPerSuccessUsd: 0,
      evidenceGaps: { missingAnswererModelId: [], missingIntermediateModelId: [], unknownCost: [] },
    });
  }
}, 60_000);

it('rejects an invented menu price and a recommendation citing absent evidence', async () => {
  const menu = structuredClone(structuredReplies.menu) as {
    pages: { lines: { price: object }[] }[];
  };
  menu.pages[0].lines[0].price = { raw: '12', amount: '12', currency: null };
  const growth = {
    recommendations: [
      {
        actionRef: 'a4',
        hypothesis: 'REVIEW_RETAIL',
        evidenceRefs: ['e8'],
        limitations: ['OBSERVATIONAL'],
      },
    ],
  };
  for (const [id, output] of [
    ['menu', menu],
    ['growth', growth],
  ] as const) {
    const result = await measure(
      benchmarkCases.find((c) => c.id === id)!,
      candidates[0],
      [],
      output
    );
    expect(result.row.steps).toHaveLength(1);
    expect(result.row.passed).toBe(false);
  }
});

it('charges all measured attempts, counts fallback answers against the candidate and includes failures in p95', () => {
  const candidate = { provider: 'openai', modelId: 'candidate' };
  const other = { provider: 'openai', modelId: 'fallback' };
  const row: MeasuredCase = {
    id: 'read',
    candidate,
    answerer: candidate,
    steps: [candidate],
    passed: true,
    elapsedMs: 10,
    costUsd: 0.01,
  };
  const cases = [
    row,
    { ...row, answerer: other, steps: [other], elapsedMs: 100, costUsd: 0.02 },
    { ...row, answerer: null, steps: [], passed: false, elapsedMs: 800, costUsd: 0.03 },
  ];
  expect(summarizeCases(cases)).toEqual({
    successes: 1,
    total: 3,
    taskSuccess: 1 / 3,
    p95Ms: 800,
    fallbackRate: 1 / 3,
    costPerSuccessUsd: 0.06,
    evidenceGaps: {
      missingAnswererModelId: ['read'],
      missingIntermediateModelId: [],
      unknownCost: [],
    },
  });
  expect(summarizeCases([{ ...row, costUsd: null }]).costPerSuccessUsd).toBeNull();
});

it('identifies missing answerer IDs and unknown costs by case, including failed attempts', () => {
  const candidate = { provider: 'fixture', modelId: 'candidate' };
  const row = {
    candidate,
    answerer: candidate,
    steps: [candidate],
    passed: true,
    elapsedMs: 1,
    costUsd: 0,
  };
  const summary = summarizeCases([
    { ...row, id: 'known' },
    { ...row, id: 'unattributed', answerer: null },
    { ...row, id: 'blank', answerer: { ...candidate, modelId: '  ' } },
    { ...row, id: 'failed', passed: false, costUsd: null },
    { ...row, id: 'unpriced', costUsd: NaN },
  ]);
  expect(summary).toMatchObject({
    successes: 2,
    fallbackRate: 0,
    costPerSuccessUsd: null,
    evidenceGaps: {
      missingAnswererModelId: ['unattributed', 'blank'],
      unknownCost: ['failed', 'unpriced'],
    },
  });
});

it('reports intermediate gaps once per case separately from the final answerer', () => {
  const candidate = { provider: 'fixture', modelId: 'candidate' };
  const blank = { ...candidate, modelId: '  ' };
  const measureSteps = (id: string, steps: MeasuredCase['steps']): MeasuredCase => ({
    id,
    candidate,
    steps,
    answerer: steps.at(-1) ?? null,
    passed: true,
    elapsedMs: 1,
    costUsd: 0,
  });
  const summary = summarizeCases([
    measureSteps('complete', [candidate, candidate]),
    measureSteps('intermediate', [candidate, blank, blank, candidate]),
    measureSteps('final', [candidate, blank]),
    measureSteps('both', [blank, candidate, blank]),
  ]);
  expect(summary.successes).toBe(1);
  expect(summary.fallbackRate).toBe(0);
  expect(summary.evidenceGaps).toEqual({
    missingAnswererModelId: ['final', 'both'],
    missingIntermediateModelId: ['intermediate', 'both'],
    unknownCost: [],
  });
});
