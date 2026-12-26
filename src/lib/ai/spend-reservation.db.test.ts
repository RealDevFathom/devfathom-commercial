/**
 * @vitest-environment node
 *
 * P48 — the AI spend cap against a REAL, migrated PostgreSQL.
 *
 * N1.1: the cap used to admit a call by reading recorded spend, with nothing
 * reserved, so concurrent calls near the cap could all pass and overshoot it.
 * A call now reserves its estimated cost under a per-provider lock before it
 * reaches the provider, and settles to the billed cost afterwards.
 *
 * N1.4: each attempt's cost used to be rounded to 8 decimal places on insert,
 * so many small calls summed to less than was billed. Costs are now stored
 * exactly and summed before the one rounding.
 *
 * Every provider is a mock: no real AI provider is ever called.
 *
 * Requires TEST_DATABASE_URL (a migrated throwaway database, never
 * DATABASE_URL). Without it the suite reports itself skipped.
 *
 * DELIBERATELY DOES NOT CALL `assertRlsEnforcingRole` (#39): nothing asserted
 * here is decided by row-level security. Every read and write goes through
 * `withPlatformDb`, and each run uses its own far-future Karachi month and its
 * own feature and model names, so assertions only ever see this run's rows.
 */
import { randomBytes } from 'node:crypto';

import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3GenerateResult,
} from '@ai-sdk/provider';
import { PrismaPg } from '@prisma/adapter-pg';
import { generateText } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '@/generated/prisma/client';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;

// See jobs.purge.db.test.ts: hand the adapter a connection string so the
// duplicated `pg` module under Vitest cannot break the shared client.
vi.mock('@/lib/db', () => ({
  db: new PrismaClient({
    adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL, max: 10 }),
    log: ['error'],
  }),
}));

const suffix = randomBytes(6).toString('hex');
const FEATURE = `p48.spend-reservation.${suffix}`;
const PRICED_MODEL = `p48-priced-${suffix}`;
// Far-future Karachi months, so reruns and real data never collide.
const year = 3000 + (parseInt(suffix.slice(0, 6), 16) % 6000);
const CONCURRENT_AT = new Date(Date.UTC(year, 1, 15, 12)); // February
const ROUTER_AT = new Date(Date.UTC(year, 4, 15, 12)); // May
const RELEASE_AT = new Date(Date.UTC(year, 7, 15, 12)); // August
const ROUNDING_AT = new Date(Date.UTC(year, 10, 15, 12)); // November

const ENV = {
  NODE_ENV: 'production',
  AI_PROVIDER: 'auto',
  OPENAI_API_KEY_SECRET_ID: 'devfathom/test/openai-api-key',
  ANTHROPIC_API_KEY_SECRET_ID: '',
  BEDROCK_REGION: '',
  AI_BEDROCK_REGION: '',
};

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let spend: typeof import('./spend');
let router: typeof import('./router');
let provider: typeof import('./provider');

async function seed(db: ScopedDb, costUsd: string, createdAt: Date) {
  await db.$executeRawUnsafe(
    `INSERT INTO "ai_provider_usage"
       ("id", "provider", "tier", "model", "feature", "inputTokens", "outputTokens", "costUsd", "createdAt")
     VALUES ($1, 'openai', 'standard', 'gpt-6-luna', $2, 0, 0, $3::numeric, $4)`,
    `p48_seed_${suffix}_${createdAt.getTime()}`,
    FEATURE,
    costUsd,
    createdAt
  );
}

async function ledgerTotal(at: Date) {
  const { from, to } = router.karachiMonthBounds(at);
  const rows = await withPlatformDb((db) =>
    db.$queryRawUnsafe<Array<{ total: string; unsettled: number; rows: number }>>(
      `SELECT COALESCE(SUM("costUsd"), 0)::text AS "total",
              COUNT(*) FILTER (WHERE NOT "settled")::int AS "unsettled",
              COUNT(*)::int AS "rows"
         FROM "ai_provider_usage"
        WHERE "feature" = $1 AND "createdAt" >= $2 AND "createdAt" < $3`,
      FEATURE,
      from,
      to
    )
  );
  return rows[0];
}

/** A mock provider: counts its calls and answers with fixed usage, or throws. */
function mockModel(calls: { count: number }, behaviour: 'ok' | Error, delayMs = 0) {
  const model: LanguageModelV3 = {
    specificationVersion: 'v3',
    provider: 'openai',
    modelId: 'gpt-6-luna',
    supportedUrls: {},
    async doGenerate() {
      calls.count += 1;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (behaviour instanceof Error) throw behaviour;
      return {
        content: [{ type: 'text', text: 'mock answer' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 1_000,
            noCache: 1_000,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 2_000, text: 2_000, reasoning: undefined },
        },
        warnings: [],
      } as LanguageModelV3GenerateResult;
    },
    async doStream() {
      throw new Error('not used');
    },
  };
  return model;
}

function routeThroughMock(now: Date, capUsd: number, model: LanguageModelV3) {
  router.__setRouterDependenciesForTests({
    now: () => now,
    storedSettings: async () => ({
      mode: 'ForceOpenAI',
      providerOrder: ['openai'],
      fallbackEnabled: false,
      capsUsd: { openai: capUsd },
      models: { anthropic: {}, openai: { standard: 'gpt-6-luna' }, bedrock: {} },
      updatedAt: now,
      updatedBy: null,
    }),
    apiKey: async () => 'test-key-not-real',
    model: () => model,
    alert: async () => undefined,
    // spend, reserve, settle and release stay the real PostgreSQL ledger.
  });
}

const ask = () =>
  generateText({
    model: provider.createAIModel(ENV, { feature: FEATURE, organizationId: null }).model,
    prompt: 'hello',
    maxOutputTokens: 100_000,
    maxRetries: 0,
  });

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

describeIfDatabase('AI spend reservations on PostgreSQL', () => {
  beforeAll(async () => {
    ({ withPlatformDb } = await import('@/lib/tenancy/scoped-db'));
    spend = await import('./spend');
    router = await import('./router');
    provider = await import('./provider');
    await withPlatformDb((db) =>
      db.$executeRawUnsafe(
        `INSERT INTO "ai_model_prices" ("id", "provider", "model", "inputUsdPerMTok", "outputUsdPerMTok", "effectiveFrom")
         VALUES ($1, 'openai', $2, 1.234567, 0, '2000-01-01T00:00:00Z')`,
        `p48_price_${suffix}`,
        PRICED_MODEL
      )
    );
  }, 60_000);

  afterEach(() => {
    router?.__setRouterDependenciesForTests(null);
  });

  afterAll(async () => {
    if (!withPlatformDb) return;
    await withPlatformDb(async (db) => {
      await db.$executeRawUnsafe(`DELETE FROM "ai_provider_usage" WHERE "feature" = $1`, FEATURE);
      await db.$executeRawUnsafe(`DELETE FROM "ai_model_prices" WHERE "model" = $1`, PRICED_MODEL);
    });
  }, 60_000);

  it('admits only one of two concurrent reservations that would together pass the cap (N1.1)', async () => {
    await withPlatformDb((db) => seed(db, '0.95', CONCURRENT_AT));
    const { from, to } = router.karachiMonthBounds(CONCURRENT_AT);
    // gpt-6-luna lists at $0.50 per million output tokens: 100,000 tokens is $0.05.
    const request = {
      provider: 'openai' as const,
      tier: 'standard' as const,
      model: 'gpt-6-luna',
      feature: FEATURE,
      organizationId: null,
      capUsd: 1,
      from,
      to,
      createdAt: CONCURRENT_AT,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 100_000,
    };
    const results = await Promise.all([
      spend.reserveProviderSpend(request),
      spend.reserveProviderSpend(request),
    ]);
    expect(results.filter((result) => result.reserved)).toHaveLength(1);
    expect(results.filter((result) => !result.reserved)).toHaveLength(1);
    // The reservation counts as spend before the call has been billed.
    expect(await spend.readProviderSpend('openai', from, to)).toBeCloseTo(1, 12);
    await expect(ledgerTotal(CONCURRENT_AT)).resolves.toEqual({
      total: '1.000000000000',
      unsettled: 1,
      rows: 2,
    });
  });

  it('reserves GPT-6.2 Sol at the estimated context length and settles at the actual length', async () => {
    const createdAt = new Date(Date.UTC(year, 2, 15, 12));
    const request = {
      provider: 'openai' as const,
      tier: 'standard' as const,
      model: 'gpt-6.2-sol',
      feature: FEATURE,
      ...router.karachiMonthBounds(createdAt),
      createdAt,
      estimatedInputTokens: 272_001,
      estimatedOutputTokens: 100,
    };
    await expect(spend.reserveProviderSpend({ ...request, capUsd: 1 })).resolves.toMatchObject({
      reserved: false,
    });
    const reservation = await spend.reserveProviderSpend({ ...request, capUsd: 2 });
    if (!reservation.reserved) throw new Error('Expected the long request to fit the $2 cap');
    expect(reservation.estimateUsd).toBe(1.089504);
    await spend.settleProviderSpend(reservation.id, { inputTokens: 272_000, outputTokens: 100 });
    await expect(ledgerTotal(createdAt)).resolves.toEqual({
      total: '0.545000000000',
      unsettled: 0,
      rows: 1,
    });
  });

  it('lets only one of two concurrent routed calls near the cap reach the provider', async () => {
    // Headroom for one call: each reserves about $0.05 (100,000 output tokens at $0.50
    // per million, plus its short prompt), and two would pass the $1 cap.
    await withPlatformDb((db) => seed(db, '0.94', ROUTER_AT));
    const calls = { count: 0 };
    // The provider is slow, so both calls are in flight together.
    routeThroughMock(ROUTER_AT, 1, mockModel(calls, 'ok', 200));
    const outcomes = await Promise.allSettled([ask(), ask()]);
    expect(calls.count).toBe(1);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(refused?.status === 'rejected' && refused.reason).toMatchObject({
      name: 'AIUnavailableError',
      reason: 'CAPPED',
    });
    // Settled to the billed cost: 1,000 input at $0.10 and 2,000 output at $0.50 per
    // million is $0.0011, replacing the $0.05 estimate.
    await expect(ledgerTotal(ROUTER_AT)).resolves.toEqual({
      total: '0.941100000000',
      unsettled: 0,
      // The seed and the one settled call: the refused call left no row.
      rows: 2,
    });
  });

  it('releases the reservation when the provider call fails, leaving no row', async () => {
    const calls = { count: 0 };
    // A bad request is never retried or failed over.
    const refusal = new APICallError({
      message: 'HTTP 400',
      url: 'https://provider.invalid',
      requestBodyValues: {},
      statusCode: 400,
    });
    routeThroughMock(RELEASE_AT, 1, mockModel(calls, refusal));
    await expect(ask()).rejects.toThrow();
    expect(calls.count).toBe(1);
    // No row at all: the spend report counts ledger rows as calls.
    await expect(ledgerTotal(RELEASE_AT)).resolves.toEqual({
      total: '0',
      unsettled: 0,
      rows: 0,
    });
  });

  it('sums many sub-cent calls exactly and rounds only the total (N1.4)', async () => {
    // $1.234567 per million input tokens: one token costs $0.000001234567, which
    // eight stored decimal places would cut to $0.00000123 on every call.
    for (let call = 0; call < 40; call++) {
      await spend.recordProviderUsage({
        provider: 'openai',
        tier: 'cheap',
        model: PRICED_MODEL,
        feature: FEATURE,
        inputTokens: 1,
        outputTokens: 0,
        createdAt: ROUNDING_AT,
      });
    }
    await expect(ledgerTotal(ROUNDING_AT)).resolves.toEqual({
      total: '0.000049382680',
      unsettled: 0,
      rows: 40,
    });
    const { from, to } = router.karachiMonthBounds(ROUNDING_AT);
    expect(await spend.readProviderSpend('openai', from, to)).toBe(0.00004938268);
  });
});
