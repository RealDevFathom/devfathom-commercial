import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { ASK_FATHOM_MAX_OUTPUT_TOKENS } from '../src/lib/ai/assistant-request';
import { ASK_FATHOM_MAX_MODEL_CALLS } from '../src/lib/ai/turn-budget';

export const candidates = ['gpt-6.1-sol', 'gpt-6.2-sol'] as const;
export const capMicroUsd = 100_000_000;
// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/models/gpt-6.1-sol
// https://developers.openai.com/api/docs/models/gpt-6.2-sol
const verifiedDate = '2026-11-30';
const contextTokens = 1_050_000;
// Preflight must not load the server-only router. The mock suite checks
// these profiles against the exact caps it passes to the provider.
const routerDefaultOutputTokens = 8_192;
// Global Standard. The most expensive input bucket is a 12h cache write ($5/M).
// Reserve long-context rates for every token, even for short requests.
const inputMicroUsdPerToken = 5 * 2;
const outputMicroUsdPerToken = 10 * 1.5;

function turn(turns = 1) {
  return { attempts: turns * ASK_FATHOM_MAX_MODEL_CALLS, output: ASK_FATHOM_MAX_OUTPUT_TOKENS };
}
function structured(output: number, generations = 1) {
  // The router permits one transient retry. Growth also permits one repair.
  return { attempts: generations * 2, output };
}
export const profiles = {
  'two-tool-read': turn(),
  'ambiguous-name': turn(),
  'denied-write': turn(2),
  'approved-write': turn(2),
  'report-en': turn(),
  'report-ur': turn(),
  'report-roman-ur': turn(),
  menu: structured(routerDefaultOutputTokens),
  pack: structured(300),
  prescription: structured(routerDefaultOutputTokens),
  invoice: structured(8_000),
  growth: structured(1_000, 2),
};
export type CaseId = keyof typeof profiles;

function cost(input: number, output: number) {
  return input * inputMicroUsdPerToken + output * outputMicroUsdPerToken;
}
export function benchmarkBound() {
  let attempts = 0;
  let outputTokens = 0;
  for (const profile of Object.values(profiles)) {
    const count = candidates.length * profile.attempts;
    attempts += count;
    outputTokens += count * profile.output;
  }
  // The provider context ceiling covers the serialized system instructions, schemas,
  // all messages and tool results, image tokens (including tiling), and repair history.
  // Reserve the full context for input AND the output limit including hidden reasoning.
  const inputTokens = attempts * contextTokens;
  const reservationMicroUsd = cost(inputTokens, outputTokens);
  return {
    verifiedDate,
    attempts,
    inputTokens,
    outputTokens,
    reservationMicroUsd,
    capMicroUsd,
    affordable: reservationMicroUsd <= capMicroUsd,
  };
}

export function requireAffordableComparison(reservedMicroUsd = 0) {
  const bound = benchmarkBound();
  if (
    !Number.isSafeInteger(reservedMicroUsd) ||
    reservedMicroUsd < 0 ||
    bound.reservationMicroUsd > capMicroUsd - reservedMicroUsd
  ) {
    throw new Error(
      `Full comparison requires a $${bound.reservationMicroUsd / 1e6} reservation against the cumulative $100 ceiling`
    );
  }
}

type BenchmarkBilling = {
  projectId: string;
  verifiedGlobalStandardProjectId: string;
  // Supplied by the benchmark owner, never inferred from application credentials.
  benchmarkCredential: { projectId: string; value: string };
};

// The caller owns one durable database for this approval, shared across both candidates,
// runs and workers. Store reservations only, never authorization headers or request bodies.
export function guardedBenchmarkFetch(
  db: DatabaseSync,
  modelId: string,
  caseId: CaseId,
  billing: BenchmarkBilling,
  transport: typeof fetch
): typeof fetch {
  db.exec(`CREATE TABLE IF NOT EXISTS benchmark_reservations (
    model TEXT NOT NULL, scenario TEXT NOT NULL, micro_usd INTEGER NOT NULL CHECK (micro_usd > 0)
  ) STRICT`);
  const reserve = db.prepare(`INSERT INTO benchmark_reservations (model, scenario, micro_usd)
    SELECT ?, ?, ? WHERE
      (SELECT COALESCE(SUM(micro_usd), 0) FROM benchmark_reservations) <= ?
      AND (SELECT COUNT(*) FROM benchmark_reservations WHERE model = ? AND scenario = ?) < ?`);
  return async (url, init) => {
    if (
      !/^proj_[a-zA-Z0-9_-]+$/.test(billing.projectId) ||
      billing.projectId !== billing.verifiedGlobalStandardProjectId ||
      billing.benchmarkCredential?.projectId !== billing.projectId ||
      !billing.benchmarkCredential.value?.trim()
    ) {
      throw new Error(
        'Explicit benchmark credential and verified billed global Standard project required'
      );
    }
    if (new Date().toISOString().slice(0, 10) !== verifiedDate)
      throw new Error('Reverify published benchmark pricing and limits before sending');
    const endpoint = 'https://api.openai.com/v1/responses';
    if (
      !candidates.some((candidate) => candidate === modelId) ||
      !Object.hasOwn(profiles, caseId) ||
      String(url) !== endpoint ||
      init?.method !== 'POST' ||
      typeof init.body !== 'string'
    ) {
      throw new Error('Unpriced benchmark provider, endpoint, model or case');
    }
    const body = JSON.parse(init.body);
    if (
      !body ||
      body.model !== modelId ||
      !inlineInput.safeParse(body.input).success ||
      (body.service_tier !== undefined && body.service_tier !== 'default') ||
      (body.tool_choice !== undefined && !localToolChoice.safeParse(body.tool_choice).success) ||
      (body.include !== undefined &&
        !z.array(z.literal('reasoning.encrypted_content')).safeParse(body.include).success) ||
      (body.tools !== undefined &&
        (!Array.isArray(body.tools) ||
          body.tools.some((tool: { type?: string }) => tool?.type !== 'function'))) ||
      Object.keys(body).some((key) => !pricedFields.has(key))
    ) {
      throw new Error('Unpriced benchmark request');
    }
    const profile = profiles[caseId];
    const output = body.max_output_tokens;
    if (output !== profile.output) throw new Error('Unbounded or unexpected output token limit');

    const requestBody = JSON.stringify({ ...body, service_tier: 'default', store: false });
    const headers = new Headers({
      'content-type': 'application/json',
      authorization: 'Bearer ' + billing.benchmarkCredential.value,
      'OpenAI-Project': billing.projectId,
    });
    const amount = cost(contextTokens, output);
    // A single autocommitted SQLite write serializes concurrent senders. Commit before
    // handing off, and retain the full reservation on errors, aborts and missing usage.
    if (db.isTransaction) throw new Error('Benchmark reservation must commit before dispatch');
    if (
      reserve.run(modelId, caseId, amount, capMicroUsd - amount, modelId, caseId, profile.attempts)
        .changes !== 1
    )
      throw new Error('Cumulative dollar or case attempt limit reached');
    return transport(endpoint, {
      method: 'POST',
      headers,
      body: requestBody,
      signal: init.signal,
      redirect: 'error',
    });
  };
}

// Only inline synthetic text, JPEGs and locally executed function history have
// been priced. Reject remote files, references and provider-hosted tool modes.
const localToolChoice = z.union([
  z.enum(['auto', 'none', 'required']),
  z.strictObject({ type: z.literal('function'), name: z.string() }),
]);
const content = z.union([
  z.object({ type: z.enum(['input_text', 'output_text']), text: z.string() }),
  z
    .object({
      type: z.literal('input_image'),
      image_url: z.string().regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/),
      detail: z.enum(['auto', 'low', 'high', 'original']).optional(),
    })
    .strict(),
]);
const inlineInput = z.array(
  z.union([
    z.object({
      type: z.literal('message').optional(),
      role: z.enum(['system', 'developer', 'user', 'assistant']),
      content: z.union([z.string(), z.array(content)]),
    }),
    z.object({
      type: z.literal('function_call'),
      name: z.string(),
      call_id: z.string(),
      arguments: z.string(),
    }),
    z.object({
      type: z.literal('function_call_output'),
      call_id: z.string(),
      output: z.union([z.string(), z.array(content)]),
    }),
    z.object({
      type: z.literal('reasoning'),
      encrypted_content: z.string(),
      summary: z.array(z.object({ type: z.literal('summary_text'), text: z.string() })),
    }),
  ])
);
const pricedFields = new Set([
  'model',
  'input',
  'instructions',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'text',
  'reasoning',
  'max_output_tokens',
  'stream',
  'store',
  'service_tier',
  'temperature',
  'top_p',
  'include',
  'metadata',
]);
