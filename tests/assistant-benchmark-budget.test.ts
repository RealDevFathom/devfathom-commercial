/** @vitest-environment node */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { benchmarkCases } from '../scripts/assistant-benchmark-cases';
import {
  candidates,
  guardedBenchmarkFetch,
  profiles,
  requireAffordableComparison,
} from '../scripts/assistant-benchmark-budget';

const billing = {
  projectId: 'proj_fixture',
  verifiedGlobalStandardProjectId: 'proj_fixture',
  benchmarkCredential: { projectId: 'proj_fixture', value: 'offline-fixture' },
};
const endpoint = 'https://api.openai.com/v1/responses';
const model = candidates[0];
function request(fields: Record<string, unknown> = {}) {
  return {
    method: 'POST',
    body: JSON.stringify({ model, input: [{ role: 'user', content: 'synthetic' }], ...fields }),
  };
}
let db: DatabaseSync;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  db = new DatabaseSync(':memory:');
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

it('prints the full two-candidate ceiling without starting a provider', () => {
  const result = spawnSync(
    process.execPath,
    ['--require', 'tsx/cjs', 'scripts/assistant-eval.ts', '--preflight'],
    { encoding: 'utf8', timeout: 5000 }
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    attempts: 96,
    inputTokens: 100800000,
    outputTokens: 214_736,
    reservationMicroUsd: 1_011_221_040,
    affordable: false,
  });
});

it('refuses the full comparison before any network path, even from an empty ledger', () => {
  expect(Object.keys(profiles)).toEqual(benchmarkCases.map((c) => c.id));
  const send = vi.fn();
  expect(() => {
    requireAffordableComparison();
    send();
  }).toThrow(/1011\.22104/);
  expect(send).not.toHaveBeenCalled();
  // Each of the four isolated CLI invocations has its own 5s timeout.
  for (const args of [[], ['--live'], ['--live', '--mock'], ['1']]) {
    const result = spawnSync(
      process.execPath,
      ['--require', 'tsx/cjs', 'scripts/assistant-eval.ts', ...args],
      { encoding: 'utf8', timeout: 5000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/cumulative \$100 ceiling|Usage/);
  }
}, 21_000);

it('refuses the historical seeded command before loading any provider or database', () => {
  const result = spawnSync(
    process.execPath,
    ['--require', 'tsx/cjs', 'scripts/assistant-eval-seeded.ts', '1'],
    { encoding: 'utf8', timeout: 5000 }
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Live seeded evaluation is disabled');
});

it('blocks missing or mismatched explicit project attribution and benchmark credentials', async () => {
  const send = vi.fn();
  for (const bad of [
    { ...billing, projectId: '' },
    { ...billing, verifiedGlobalStandardProjectId: 'proj_other' },
    { ...billing, benchmarkCredential: { projectId: 'proj_other', value: 'offline-fixture' } },
    { ...billing, benchmarkCredential: { projectId: 'proj_fixture', value: '' } },
  ]) {
    await expect(
      guardedBenchmarkFetch(db, model, 'menu', bad, send)(endpoint, request())
    ).rejects.toThrow(/verified billed/);
  }
  expect(send).not.toHaveBeenCalled();
});

it('rejects unpriced routes, inputs, options, stale pricing and lost output caps before dispatch', async () => {
  const send = vi.fn();
  for (const caseId of ['report-en', 'menu', 'prescription'] as const) {
    const capped = guardedBenchmarkFetch(db, model, caseId, billing, send);
    await expect(capped(endpoint, request())).rejects.toThrow(/output token limit/);
    await expect(capped(endpoint, request({ max_output_tokens: 128000 }))).rejects.toThrow(
      /output token limit/
    );
  }
  const guarded = guardedBenchmarkFetch(db, model, 'pack', billing, send);
  for (const fields of [
    {},
    { max_output_tokens: 301 },
    { max_output_tokens: 1 },
    { max_output_tokens: null },
    { max_output_tokens: 0 },
    { model: candidates[1], max_output_tokens: 300 },
    { service_tier: 'priority', max_output_tokens: 300 },
    { tools: [{ type: 'web_search' }], max_output_tokens: 300 },
    { tool_choice: { type: 'web_search' }, max_output_tokens: 300 },
    { previous_response_id: 'other', max_output_tokens: 300 },
    {
      input: [
        {
          role: 'user',
          content: [{ type: 'input_image', image_url: 'https://invalid.example/image.jpg' }],
        },
      ],
      max_output_tokens: 300,
    },
    { input: [{ type: 'item_reference', id: 'other' }], max_output_tokens: 300 },
  ])
    await expect(guarded(endpoint, request(fields))).rejects.toThrow();
  await expect(
    guarded('https://api.anthropic.com/v1/messages', request({ max_output_tokens: 300 }))
  ).rejects.toThrow();
  await expect(
    guardedBenchmarkFetch(db, 'other', 'menu', billing, send)(endpoint, request())
  ).rejects.toThrow();
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  await expect(guarded(endpoint, request({ max_output_tokens: 300 }))).rejects.toThrow(/Reverify/);
  expect(send).not.toHaveBeenCalled();
});

it('reserves full context and reasoning before each serialized SDK attempt, including a retry', async () => {
  const observations: { url: string; init?: RequestInit; reserved: unknown }[] = [];
  const send = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    observations.push({
      url: String(url),
      init,
      reserved: db.prepare('SELECT SUM(micro_usd) AS cost FROM benchmark_reservations').get()?.cost,
    });
    return Response.json(
      { error: { message: 'synthetic failure', type: 'server_error', code: 'server_error' } },
      { status: 503 }
    );
  });
  const provider = createOpenAI({
    apiKey: 'offline-fixture',
    fetch: guardedBenchmarkFetch(db, model, 'pack', billing, send),
  });
  const attempt = () =>
    generateText({
      model: provider.responses(model),
      system: 'Read the synthetic label.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Transcribe' },
            { type: 'file', data: new Uint8Array([255, 216, 255]), mediaType: 'image/jpeg' },
          ],
        },
      ],
      maxRetries: 0,
      maxOutputTokens: 300,
    });
  await expect(attempt()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  await expect(attempt()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
  await expect(attempt()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
  expect(observations.map((row) => row.reserved)).toEqual([10_504_500, 21_009_000]);
  for (const { url, init } of observations) {
    expect(url).toBe(endpoint);
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('OpenAI-Project')).toBe(billing.projectId);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model,
      service_tier: 'default',
      store: false,
      max_output_tokens: 300,
    });
    expect(JSON.stringify(body.input)).toContain('data:image/jpeg;base64,');
    expect(JSON.stringify(body.input)).toContain('Read the synthetic label.');
  }
});

it('shares the last dollars across concurrent candidates and retains failed reservations after reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-budget-'));
  const file = join(dir, 'reservations.sqlite');
  const send = vi.fn(async () => {
    throw new Error('synthetic connection lost');
  });
  const first = new DatabaseSync(file);
  const second = new DatabaseSync(file);
  try {
    const calls = candidates.map((candidate, index) => {
      const guarded = guardedBenchmarkFetch(
        index ? second : first,
        candidate,
        'approved-write',
        billing,
        send
      );
      return () => guarded(endpoint, request({ model: candidate, max_output_tokens: 1500 }));
    });
    await Promise.allSettled(Array.from({ length: 10 }, (_, i) => calls[i % 2]()));
    expect(send).toHaveBeenCalledTimes(9);
    expect(
      first.prepare('SELECT SUM(micro_usd) AS cost FROM benchmark_reservations').get()?.cost
    ).toBe(94_702_500);
  } finally {
    first.close();
    second.close();
  }
  const reopened = new DatabaseSync(file);
  try {
    await expect(
      guardedBenchmarkFetch(
        reopened,
        model,
        'growth',
        billing,
        send
      )(endpoint, request({ max_output_tokens: 1000 }))
    ).rejects.toThrow(/Cumulative/);
    expect(send).toHaveBeenCalledTimes(9);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('charges every growth retry and repair and rejects a fifth attempt or an uncommitted reservation', async () => {
  const send = vi.fn(async () => Response.json({ error: 'synthetic' }, { status: 429 }));
  const guarded = guardedBenchmarkFetch(db, model, 'growth', billing, send);
  const body = request({
    max_output_tokens: 1000,
    instructions: 'Use only the supplied evidence',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Synthetic evidence' }] },
      { type: 'function_call', call_id: 'local', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'local', output: 'synthetic result' },
      { role: 'user', content: 'Repair the missing citation' },
    ],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    text: { format: { type: 'json_schema', name: 'synthetic', schema: { type: 'object' } } },
  });
  db.exec('BEGIN');
  await expect(guarded(endpoint, body)).rejects.toThrow(/commit/);
  db.exec('ROLLBACK');
  expect(send).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) expect((await guarded(endpoint, body)).status).toBe(429);
  await expect(guarded(endpoint, body)).rejects.toThrow(/attempt limit/);
  expect(send).toHaveBeenCalledTimes(4);
  expect(db.prepare('SELECT SUM(micro_usd) AS cost FROM benchmark_reservations').get()?.cost).toBe(
    42060000
  );
});
