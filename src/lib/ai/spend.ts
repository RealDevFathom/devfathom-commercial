import 'server-only';

import { randomUUID } from 'node:crypto';

import { Prisma } from '@/generated/prisma/client';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

import { isRoutedProvider, listPriceFor, type TieredAIProviderName } from './model-defaults';
import type { AITier } from './tiers';

// ---------------------------------------------------------------------------
// Tenant attribution (develop, #663): which organization and branch used AI.
// ---------------------------------------------------------------------------

export type AIUsageRecord = {
  organizationId: string;
  branchId: string;
  feature: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
};

/** Persist tenant-attributed metering. Callers decide whether metering is fail-open. */
export async function recordAIUsage(usage: AIUsageRecord): Promise<void> {
  await withTenantDb(
    usage.organizationId,
    async (db) => {
      await db.aIUsage.create({ data: usage });
    },
    { skipDrain: true }
  );
}

// ---------------------------------------------------------------------------
// Platform routing policy and spend ledger (SuperAdmin; platform-only RLS).
// ---------------------------------------------------------------------------

export type AIRoutingMode = 'Auto' | 'ForceAnthropic' | 'ForceOpenAI' | 'ForceBedrock' | 'Disabled';

/** The saved SuperAdmin overrides. Absent values fall back to the environment. */
export type StoredAISettings = {
  mode: AIRoutingMode;
  providerOrder: TieredAIProviderName[];
  fallbackEnabled: boolean;
  capsUsd: Partial<Record<TieredAIProviderName, number>>;
  models: Record<TieredAIProviderName, Partial<Record<AITier, string>>>;
  updatedAt: Date;
  updatedBy: string | null;
};

type SettingsRow = {
  mode: AIRoutingMode;
  providerOrder: string[];
  fallbackEnabled: boolean;
  anthropicMonthlyCapUsd: Prisma.Decimal | null;
  openaiMonthlyCapUsd: Prisma.Decimal | null;
  bedrockMonthlyCapUsd: Prisma.Decimal | null;
  cheapAnthropicModel: string | null;
  standardAnthropicModel: string | null;
  deepAnthropicModel: string | null;
  cheapOpenaiModel: string | null;
  standardOpenaiModel: string | null;
  deepOpenaiModel: string | null;
  cheapBedrockModel: string | null;
  standardBedrockModel: string | null;
  deepBedrockModel: string | null;
  updatedAt: Date;
  updatedBy: string | null;
};

const optionalNumber = (value: Prisma.Decimal | null) =>
  value === null ? undefined : Number(value);
const optionalText = (value: string | null) => value?.trim() || undefined;

export function storedSettingsFromRow(row: SettingsRow): StoredAISettings {
  return {
    mode: row.mode,
    providerOrder: row.providerOrder.filter(isRoutedProvider),
    fallbackEnabled: row.fallbackEnabled,
    capsUsd: {
      anthropic: optionalNumber(row.anthropicMonthlyCapUsd),
      openai: optionalNumber(row.openaiMonthlyCapUsd),
      bedrock: optionalNumber(row.bedrockMonthlyCapUsd),
    },
    models: {
      anthropic: {
        cheap: optionalText(row.cheapAnthropicModel),
        standard: optionalText(row.standardAnthropicModel),
        deep: optionalText(row.deepAnthropicModel),
      },
      openai: {
        cheap: optionalText(row.cheapOpenaiModel),
        standard: optionalText(row.standardOpenaiModel),
        deep: optionalText(row.deepOpenaiModel),
      },
      bedrock: {
        cheap: optionalText(row.cheapBedrockModel),
        standard: optionalText(row.standardBedrockModel),
        deep: optionalText(row.deepBedrockModel),
      },
    },
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
}

/** The saved SuperAdmin settings, or null before anyone has saved them. */
export async function readStoredAISettings(): Promise<StoredAISettings | null> {
  return withPlatformDb(async (db) => {
    const rows = await db.$queryRaw<SettingsRow[]>(
      Prisma.sql`SELECT * FROM "ai_settings" WHERE "id" = 'default' LIMIT 1`
    );
    return rows[0] ? storedSettingsFromRow(rows[0]) : null;
  });
}

/**
 * Recorded USD spend for one provider in [from, to), reservations for calls still in
 * flight included. The exact stored costs are summed first and converted once.
 */
export async function readProviderSpend(
  provider: TieredAIProviderName,
  from: Date,
  to: Date
): Promise<number> {
  return withPlatformDb(async (db) => Number(await sumProviderSpend(db, provider, from, to)));
}

async function sumProviderSpend(
  db: ScopedDb,
  provider: TieredAIProviderName,
  from: Date,
  to: Date
): Promise<string> {
  const rows = await db.$queryRaw<Array<{ total: string }>>(Prisma.sql`
      SELECT COALESCE(SUM("costUsd"), 0)::text AS total FROM "ai_provider_usage"
      WHERE "provider" = ${provider} AND "createdAt" >= ${from} AND "createdAt" < ${to}`);
  return String(rows[0]?.total ?? '0');
}

/** Floating-point USD; kept for callers that only display or compare loosely. */
export function computeAIUsageCost(
  inputTokens: number,
  outputTokens: number,
  inputUsdPerMTok: number,
  outputUsdPerMTok: number
): number {
  return (inputTokens * inputUsdPerMTok + outputTokens * outputUsdPerMTok) / 1_000_000;
}

// BigInt() rather than literals: the project targets ES2017.
const PRICE_DECIMALS = 6;
const COST_DECIMALS = 12;
const TEN = BigInt(10);
const PRICE_SCALE = TEN ** BigInt(PRICE_DECIMALS);
const COST_SCALE = TEN ** BigInt(COST_DECIMALS);

/** A non-negative USD-per-million-tokens price as integer micro-dollars, exactly. */
function priceMicros(price: string | number): bigint {
  const text = typeof price === 'number' ? price.toFixed(PRICE_DECIMALS) : price.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new RangeError('A model price must be a non-negative decimal.');
  const fraction = (match[2] ?? '').padEnd(PRICE_DECIMALS, '0');
  // Model prices are stored with six decimal places; anything finer would be a bug.
  if (/[^0]/.test(fraction.slice(PRICE_DECIMALS))) {
    throw new RangeError('A model price has more than six decimal places.');
  }
  return BigInt(match[1]) * PRICE_SCALE + BigInt(fraction.slice(0, PRICE_DECIMALS));
}

/**
 * The exact USD cost of one attempt as a decimal string with 12 places. With prices
 * at six decimal places per million tokens nothing is lost: tokens times micro-dollars
 * per million tokens is a whole number of 1e-12 USD. Never rounded here, so a month's
 * sum is rounded once, by its reader.
 */
export function exactUsageCostUsd(
  inputTokens: number,
  outputTokens: number,
  inputUsdPerMTok: string | number,
  outputUsdPerMTok: string | number
): string {
  const units =
    BigInt(inputTokens) * priceMicros(inputUsdPerMTok) +
    BigInt(outputTokens) * priceMicros(outputUsdPerMTok);
  const whole = units / COST_SCALE;
  const fraction = (units % COST_SCALE).toString().padStart(COST_DECIMALS, '0');
  return `${whole.toString()}.${fraction}`;
}

const tokenCount = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

type Rates = { input: string; output: string };

/**
 * The price for one model at one instant: the latest SuperAdmin row effective then,
 * else the code list price, else a deliberately high fallback.
 */
async function ratesAt(
  db: ScopedDb,
  provider: TieredAIProviderName,
  model: string,
  at: Date,
  inputTokens: number
): Promise<Rates> {
  const prices = await db.$queryRaw<
    Array<{ inputUsdPerMTok: Prisma.Decimal; outputUsdPerMTok: Prisma.Decimal }>
  >(Prisma.sql`
      SELECT "inputUsdPerMTok", "outputUsdPerMTok" FROM "ai_model_prices"
      WHERE "provider" = ${provider} AND "model" = ${model}
        AND "effectiveFrom" <= ${at}
      ORDER BY "effectiveFrom" DESC LIMIT 1`);
  if (prices[0]) {
    return {
      input: decimalText(prices[0].inputUsdPerMTok),
      output: decimalText(prices[0].outputUsdPerMTok),
    };
  }
  const list = listPriceFor(provider, model, inputTokens);
  return { input: list.input.toFixed(PRICE_DECIMALS), output: list.output.toFixed(PRICE_DECIMALS) };
}

/** A stored DECIMAL(14,6) price, or a plain number from a test double, as exact text. */
function decimalText(value: Prisma.Decimal | number | string): string {
  if (typeof value === 'number') return value.toFixed(PRICE_DECIMALS);
  if (typeof value === 'string') return value;
  return value.toFixed(PRICE_DECIMALS);
}

export type ProviderUsageWrite = {
  provider: TieredAIProviderName;
  tier: AITier;
  model: string;
  feature: string;
  organizationId?: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt?: Date;
};

/**
 * Price one billed attempt and append it to the platform ledger at its exact cost.
 * Returns the recorded USD cost.
 */
export async function recordProviderUsage(usage: ProviderUsageWrite): Promise<number> {
  const createdAt = usage.createdAt ?? new Date();
  const inputTokens = tokenCount(usage.inputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  return withPlatformDb(async (db) => {
    const rates = await ratesAt(db, usage.provider, usage.model, createdAt, inputTokens);
    const cost = exactUsageCostUsd(inputTokens, outputTokens, rates.input, rates.output);
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "ai_provider_usage"
        ("id", "provider", "tier", "model", "feature", "organizationId", "inputTokens", "outputTokens", "costUsd", "createdAt")
      VALUES (${randomUUID()}, ${usage.provider}, ${usage.tier}, ${usage.model}, ${usage.feature},
              ${usage.organizationId ?? null}, ${inputTokens}, ${outputTokens}, ${cost}::numeric, ${createdAt})`);
    return Number(cost);
  });
}

// ---------------------------------------------------------------------------
// Reservations: the cap is checked and the call's estimated cost reserved in one
// step, under a per-provider lock, so concurrent calls cannot pass it together.
// ---------------------------------------------------------------------------

export type SpendReservationRequest = {
  provider: TieredAIProviderName;
  tier: AITier;
  model: string;
  feature: string;
  organizationId?: string | null;
  /** The provider's monthly cap in USD. */
  capUsd: number;
  /** The cap's month, [from, to). */
  from: Date;
  to: Date;
  /** The call time; the reservation is priced and recorded at it. */
  createdAt: Date;
  /** An upper estimate of the call's tokens; the reservation is priced from these. */
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
};

export type SpendReservation =
  | { reserved: true; id: string; estimateUsd: number; spentUsd: number }
  | { reserved: false; spentUsd: number };

/** Usage to settle a reservation to: what the provider billed. */
export type SpendSettlement = { inputTokens: number; outputTokens: number };

/**
 * Reserve a call's estimated cost against the provider's monthly cap, or refuse it.
 *
 * Refused when the month's spend (earlier reservations included) has reached the cap,
 * or when this call's estimate would take it past the cap. The check and the insert
 * hold a transaction-scoped advisory lock per provider, so two calls never both see
 * the same headroom.
 */
export async function reserveProviderSpend(
  request: SpendReservationRequest
): Promise<SpendReservation> {
  const inputTokens = tokenCount(request.estimatedInputTokens);
  const outputTokens = tokenCount(request.estimatedOutputTokens);
  return withPlatformDb(async (db) => {
    await db.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai_provider_spend:${request.provider}`}, 0))`
    );
    const rates = await ratesAt(
      db,
      request.provider,
      request.model,
      request.createdAt,
      inputTokens
    );
    const estimate = exactUsageCostUsd(inputTokens, outputTokens, rates.input, rates.output);
    const spent = await sumProviderSpend(db, request.provider, request.from, request.to);
    const decision = await db.$queryRaw<Array<{ admit: boolean }>>(Prisma.sql`
      SELECT (${spent}::numeric < ${String(request.capUsd)}::numeric
              AND ${spent}::numeric + ${estimate}::numeric <= ${String(request.capUsd)}::numeric) AS admit`);
    if (!decision[0]?.admit) return { reserved: false, spentUsd: Number(spent) };
    const id = randomUUID();
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "ai_provider_usage"
        ("id", "provider", "tier", "model", "feature", "organizationId", "inputTokens", "outputTokens", "costUsd", "settled", "createdAt")
      VALUES (${id}, ${request.provider}, ${request.tier}, ${request.model}, ${request.feature},
              ${request.organizationId ?? null}, ${inputTokens}, ${outputTokens}, ${estimate}::numeric, false,
              ${request.createdAt})`);
    return { reserved: true, id, estimateUsd: Number(estimate), spentUsd: Number(spent) };
  });
}

/**
 * Replace a reservation with the billed cost. Settling twice changes nothing.
 * Returns the recorded USD cost (0 when the reservation was already settled).
 */
export async function settleProviderSpend(id: string, usage: SpendSettlement): Promise<number> {
  const inputTokens = tokenCount(usage.inputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  return withPlatformDb(async (db) => {
    const rows = await db.$queryRaw<
      Array<{ provider: TieredAIProviderName; model: string; createdAt: Date }>
    >(Prisma.sql`
      SELECT "provider", "model", "createdAt" FROM "ai_provider_usage"
      WHERE "id" = ${id} AND NOT "settled" FOR UPDATE`);
    const row = rows[0];
    if (!row || !isRoutedProvider(row.provider)) return 0;
    const rates = await ratesAt(db, row.provider, row.model, row.createdAt, inputTokens);
    const cost = exactUsageCostUsd(inputTokens, outputTokens, rates.input, rates.output);
    await db.$executeRaw(Prisma.sql`
      UPDATE "ai_provider_usage"
         SET "inputTokens" = ${inputTokens}, "outputTokens" = ${outputTokens},
             "costUsd" = ${cost}::numeric, "settled" = true
       WHERE "id" = ${id} AND NOT "settled"`);
    return Number(cost);
  });
}

/**
 * Give back a reservation whose call was never billed (it failed or was skipped).
 * The row is deleted rather than zeroed: the spend report counts ledger rows as
 * calls, and this one never reached the provider. A settled row is never touched.
 */
export async function releaseProviderSpend(id: string): Promise<void> {
  await withPlatformDb((db) =>
    db.$executeRaw(Prisma.sql`
      DELETE FROM "ai_provider_usage" WHERE "id" = ${id} AND NOT "settled"`)
  );
}
