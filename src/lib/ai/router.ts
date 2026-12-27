import 'server-only';

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from '@ai-sdk/provider';
import { generateText, type CallSettings, type Prompt } from 'ai';

import { maskPersonalDataInPrompt, promptHasUnmaskableContent } from './mask-personal-data';
import {
  AI_TIERS,
  ROUTED_AI_PROVIDERS,
  envMonthlyCapUsd,
  envProviderOrder,
  getDefaultModelId,
  listPriceFor,
  type TieredAIProviderName,
} from './model-defaults';
import {
  AIUnavailableError,
  createAIModel,
  createTieredModel,
  isRoutedProviderConfigured,
  readAISelector,
  type AIUnavailableReason,
} from './provider';
import {
  FAILURE_POLICY,
  classifyProviderError,
  retryDelayMs,
  type ProviderFailure,
} from './provider-errors';
import type { RoutedCallContext } from './routed-model';
import { loadProviderAPIKey } from './secrets';
import {
  computeAIUsageCost,
  readProviderSpend,
  readStoredAISettings,
  recordAIUsage,
  recordProviderUsage,
  releaseProviderSpend,
  reserveProviderSpend,
  settleProviderSpend,
  type AIRoutingMode,
  type ProviderUsageWrite,
  type SpendReservation,
  type SpendReservationRequest,
  type SpendSettlement,
  type StoredAISettings,
} from './spend';
import type { AITier } from './tiers';
import { traceModel } from './tracing';
import { claimModelCall, remainingMs } from './turn-budget';
import { needsDeepStrategyOptIn, resolveWorkload, type WorkloadPolicy } from './workload';

type Env = Record<string, string | undefined>;
type Provider = TieredAIProviderName;

/** Effective routing policy: SuperAdmin overrides, then environment, then defaults. */
export type RoutingSettings = {
  mode: AIRoutingMode;
  providerOrder: Provider[];
  fallbackEnabled: boolean;
  capsUsd: Record<Provider, number>;
  models: Record<Provider, Record<AITier, string>>;
  source: 'superadmin' | 'environment';
};

export function resolveRoutingSettings(
  stored: StoredAISettings | null,
  env: Env = process.env
): RoutingSettings {
  const savedOrder = [...new Set(stored?.providerOrder ?? [])];
  const models = {} as Record<Provider, Record<AITier, string>>;
  const capsUsd = {} as Record<Provider, number>;
  for (const provider of ROUTED_AI_PROVIDERS) {
    capsUsd[provider] = stored?.capsUsd[provider] ?? envMonthlyCapUsd(provider, env);
    models[provider] = {} as Record<AITier, string>;
    for (const tier of AI_TIERS) {
      models[provider][tier] = getDefaultModelId(provider, tier, stored?.models[provider], env);
    }
  }
  return {
    mode: stored?.mode ?? 'Auto',
    providerOrder: savedOrder.length ? savedOrder : envProviderOrder(env),
    fallbackEnabled: stored?.fallbackEnabled ?? true,
    capsUsd,
    models,
    source: stored ? 'superadmin' : 'environment',
  };
}

const FORCED_PROVIDER: Record<AIRoutingMode, Provider | null> = {
  Auto: null,
  ForceAnthropic: 'anthropic',
  ForceOpenAI: 'openai',
  ForceBedrock: 'bedrock',
  Disabled: null,
};

/**
 * The providers to try, in order. A SuperAdmin-forced provider is an exclusive lock:
 * the list is exactly that provider, whatever the order or the fallback switch say,
 * and no other provider is ever called. Otherwise an explicit AI_PROVIDER=<routed
 * provider> (a preference, not a lock) goes first, then the configured order. With
 * fallback off only the first is tried. Only routed providers can appear.
 */
export function candidateChain(settings: RoutingSettings, env: Env = process.env): Provider[] {
  if (settings.mode === 'Disabled') return [];
  const forced = FORCED_PROVIDER[settings.mode];
  if (forced) return [forced];
  const selector = readAISelector(env);
  const first =
    FORCED_PROVIDER[settings.mode] ?? (selector.kind === 'routed' ? selector.preferred : null);
  const order = first
    ? [first, ...settings.providerOrder.filter((provider) => provider !== first)]
    : settings.providerOrder;
  return settings.fallbackEnabled ? order : order.slice(0, 1);
}

/**
 * A workload can narrow the configured providers and specify its own order.
 * The platform fallback switch, exclusive force modes and Disabled still apply.
 */
export function workloadChain(
  settings: RoutingSettings,
  workload: WorkloadPolicy,
  env: Env = process.env
): Provider[] {
  if (settings.mode === 'Disabled') return [];
  const forced = FORCED_PROVIDER[settings.mode];
  if (forced) return [forced];
  const chain = workload.providers
    ? workload.providers.filter((provider) => settings.providerOrder.includes(provider))
    : candidateChain(settings, env);
  return workload.failover && settings.fallbackEnabled ? chain : chain.slice(0, 1);
}

/** Calendar-month bounds for Pakistan Standard Time (UTC+05:00; no DST). */
export function karachiMonthBounds(now: Date): { from: Date; to: Date } {
  const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  const year = pkt.getUTCFullYear();
  const month = pkt.getUTCMonth();
  return {
    from: new Date(Date.UTC(year, month, 1) - 5 * 60 * 60 * 1000),
    to: new Date(Date.UTC(year, month + 1, 1) - 5 * 60 * 60 * 1000),
  };
}

export type RouterDependencies = {
  now: () => Date;
  storedSettings: () => Promise<StoredAISettings | null>;
  spend: (provider: Provider, from: Date, to: Date) => Promise<number>;
  apiKey: (provider: 'anthropic' | 'openai', env: Env) => Promise<string | null>;
  model: (input: {
    provider: Provider;
    modelId: string;
    apiKey: string | null;
    env: Env;
  }) => LanguageModelV3;
  record: (usage: ProviderUsageWrite) => Promise<unknown>;
  /** Appends one platform audit row for a failed forced-provider call. Best-effort. */
  recordForcedFailure: (failure: ForcedFailureWrite) => Promise<unknown>;
  /**
   * Check the cap and reserve the call's estimated cost in one step, so concurrent
   * calls cannot pass the cap together. A refusal skips the provider as CAPPED.
   */
  reserve: (request: SpendReservationRequest) => Promise<SpendReservation>;
  /** Replace a reservation with the billed usage. */
  settle: (id: string, usage: SpendSettlement) => Promise<unknown>;
  /** Give back a reservation whose call was never billed. */
  release: (id: string) => Promise<unknown>;
  /** Best-effort cap alert after a recorded attempt. */
  alert?: (provider: Provider, now: Date) => Promise<unknown>;
  /** Best-effort SuperAdmin notification after a 401; the router dedupes per hour first. */
  authAlert?: (provider: Provider, now: Date) => Promise<unknown>;
  /** The organization's deep-strategy opt-in (tenant database). Cached 30 s; a failure means no. */
  deepStrategyEnabled: (organizationId: string) => Promise<boolean>;
  /** The wait before the one retry. Must end early, without throwing, when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Jitter source in [0, 1). */
  random: () => number;
  /**
   * Starts one attempt's first-output timer; returns its cancel function. Injected in
   * tests so a stalled provider can be timed out without waiting.
   */
  attemptTimer: (ms: number, onTimeout: () => void) => () => void;
  /**
   * Starts the time limit on one policy read and returns its cancel function. Injected
   * in tests so a stuck read can be timed out without waiting.
   */
  settingsTimer: (ms: number, onTimeout: () => void) => () => void;
};

/**
 * How long one provider attempt may take to produce its first output (a stream's
 * first text, reasoning or tool part; a generate call's whole answer). Capped by the
 * turn's remaining time. A provider that stalls past it is treated as a transient
 * timeout: retried once or failed over, and counted toward its circuit.
 */
export const ATTEMPT_FIRST_OUTPUT_TIMEOUT_MS = 20_000;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Why a forced call ended without an answer. No prompt, no upstream body, no secrets. */
export type ForcedFailureKind = 'UPSTREAM_ERROR' | 'CIRCUIT_OPEN' | 'CAPPED' | 'MISCONFIGURED';

export type ForcedFailureWrite = {
  provider: Provider;
  mode: AIRoutingMode;
  feature: string;
  tier: AITier;
  organizationId?: string | null;
  kind: ForcedFailureKind;
  createdAt: Date;
};

/**
 * The usage ledger has no failure column, so a failed forced call goes to the platform
 * audit log (success=false). Tokens and cost are zero by construction: nothing was billed.
 */
async function recordForcedFailureRow(failure: ForcedFailureWrite) {
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  await withPlatformDb((db) =>
    db.platformAuditLog.create({
      data: {
        organizationId: failure.organizationId ?? null,
        action: 'ai.forced.attempt.failed',
        targetType: 'AIProvider',
        targetId: failure.provider,
        success: false,
        error: failure.kind,
        metadata: {
          provider: failure.provider,
          mode: failure.mode,
          forced: true,
          workload: failure.feature,
          tier: failure.tier,
          kind: failure.kind,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        },
        createdAt: failure.createdAt,
      },
    })
  );
}

const defaultDependencies: RouterDependencies = {
  now: () => new Date(),
  storedSettings: readStoredAISettings,
  spend: readProviderSpend,
  apiKey: (provider, env) => loadProviderAPIKey(provider, env),
  model: (input) => createTieredModel(input) as LanguageModelV3,
  record: recordProviderUsage,
  recordForcedFailure: recordForcedFailureRow,
  reserve: reserveProviderSpend,
  settle: settleProviderSpend,
  release: releaseProviderSpend,
  alert: async (provider, now) => (await import('./usage')).maybeCreateAIBudgetAlert(provider, now),
  authAlert: async (provider, now) =>
    (await import('./usage')).maybeCreateAIAuthFailureAlert(provider, now),
  deepStrategyEnabled: async (organizationId) =>
    (await import('./deep-strategy-settings')).readDeepStrategyEnabled(organizationId),
  sleep: abortableSleep,
  random: Math.random,
  attemptTimer: (ms, onTimeout) => {
    const timer = setTimeout(onTimeout, ms);
    return () => clearTimeout(timer);
  },
  settingsTimer: (ms, onTimeout) => {
    const timer = setTimeout(onTimeout, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

let dependencies = defaultDependencies;
let settingsCache:
  { expiresAt: number; readAt: number; value: StoredAISettings | null } | undefined;
let settingsFailureLoggedAt: number | undefined;
const SETTINGS_CACHE_MS = 30_000;
/**
 * How long the last successfully read policy may stand in for an unreadable one. Past
 * this the platform policy is treated as unknown (fail closed) rather than trusted
 * forever: a Force may have been changed or lifted while the database was out.
 */
const SETTINGS_MAX_STALE_MS = 5 * 60_000;
/** The unreadable-policy failure is logged at most once per interval. */
const SETTINGS_FAILURE_LOG_MS = 60_000;
const DEEP_STRATEGY_CACHE_MS = 30_000;
const deepStrategyCache = new Map<string, { expiresAt: number; value: boolean }>();

/**
 * After a failed policy read, no further read is attempted for this long: callers in
 * the interval get the outcome the failed read produced, so an outage is not hammered
 * by one fresh failing query per AI request.
 */
const SETTINGS_FAILURE_RETRY_MS = 3_000;
/**
 * How long one policy read may take. Past this it is treated exactly like a failed read
 * and abandoned: its late result is ignored, so it can neither hang callers nor change
 * the cache out of order.
 */
const SETTINGS_READ_TIMEOUT_MS = 5_000;
let settingsInFlight: Promise<SettingsReadOutcome> | undefined;
let settingsFailure: { until: number; error: unknown } | undefined;

/**
 * The outcome of a failed read: the last known policy while it is within
 * SETTINGS_MAX_STALE_MS of its real read time, otherwise a fail-closed error. A failed
 * read never refreshes `readAt`, so the last known policy is never extended.
 */
function settingsAfterFailure(nowMs: number, error: unknown): StoredAISettings | null {
  if (settingsCache && nowMs - settingsCache.readAt <= SETTINGS_MAX_STALE_MS) {
    return settingsCache.value;
  }
  throw new AIUnavailableError(
    'SETTINGS_UNAVAILABLE',
    'The AI routing policy could not be read, so AI is unavailable. Please retry shortly.',
    { cause: error }
  );
}

/** One policy read bounded by SETTINGS_READ_TIMEOUT_MS; a late settle is ignored. */
function readStoredSettingsBounded(): Promise<StoredAISettings | null> {
  return new Promise((resolve, reject) => {
    let abandoned = false;
    let read: Promise<StoredAISettings | null>;
    try {
      read = Promise.resolve(dependencies.storedSettings());
    } catch (error) {
      reject(error);
      return;
    }
    const cancel = dependencies.settingsTimer(SETTINGS_READ_TIMEOUT_MS, () => {
      abandoned = true;
      reject(new Error('AI routing policy read timed out'));
    });
    read.then(
      (value) => {
        if (abandoned) return;
        cancel();
        resolve(value);
      },
      (error: unknown) => {
        if (abandoned) return;
        cancel();
        reject(error);
      }
    );
  });
}

type SettingsReadOutcome =
  { ok: true; value: StoredAISettings | null } | { ok: false; error: unknown; failedAt: number };

/** Never earlier than `floorMs`, so a clock that steps back cannot shorten a window. */
function freshNowMs(floorMs: number): number {
  return Math.max(dependencies.now().getTime(), floorMs);
}

async function readStoredSettings(now: Date): Promise<SettingsReadOutcome> {
  const startMs = now.getTime();
  try {
    const value = await readStoredSettingsBounded();
    settingsCache = { value, readAt: startMs, expiresAt: startMs + SETTINGS_CACHE_MS };
    settingsFailure = undefined;
    return { ok: true, value };
  } catch (error) {
    // The failure is timed from the moment the read failed (a timeout is ~5 s after it
    // began), not from when it started, or its window would already be over.
    const failedAt = freshNowMs(startMs);
    settingsFailure = { until: failedAt + SETTINGS_FAILURE_RETRY_MS, error };
    if (
      settingsFailureLoggedAt === undefined ||
      failedAt - settingsFailureLoggedAt >= SETTINGS_FAILURE_LOG_MS
    ) {
      settingsFailureLoggedAt = failedAt;
      console.error('[ai-router] could not read SuperAdmin AI settings', {
        error: errorName(error),
        hadPrevious: settingsCache !== undefined,
        usingLastKnown:
          settingsCache !== undefined && failedAt - settingsCache.readAt <= SETTINGS_MAX_STALE_MS,
      });
    }
    return { ok: false, error, failedAt };
  }
}

/**
 * A failed read keeps the last known policy for at most SETTINGS_MAX_STALE_MS, so a
 * short outage never turns a forced provider back into Auto. With no policy ever read,
 * or one too old, the platform policy is unknown and could be a Force: fail closed.
 * Every caller, including those that joined the in-flight read, is judged at its own
 * current time.
 */
function settleOutcome(outcome: SettingsReadOutcome): StoredAISettings | null {
  if (outcome.ok) return outcome.value;
  return settingsAfterFailure(freshNowMs(outcome.failedAt), outcome.error);
}

async function storedSettingsCached(now: Date): Promise<StoredAISettings | null> {
  const nowMs = now.getTime();
  if (settingsCache && settingsCache.expiresAt > nowMs) return settingsCache.value;
  // One read at a time: concurrent callers share its outcome.
  if (settingsInFlight) return settleOutcome(await settingsInFlight);
  if (settingsFailure) {
    const current = freshNowMs(nowMs);
    if (current < settingsFailure.until) {
      return settingsAfterFailure(current, settingsFailure.error);
    }
  }
  const read = readStoredSettings(now);
  settingsInFlight = read;
  try {
    return settleOutcome(await read);
  } finally {
    if (settingsInFlight === read) settingsInFlight = undefined;
  }
}

async function deepStrategyEnabledCached(organizationId: string, now: Date): Promise<boolean> {
  const cached = deepStrategyCache.get(organizationId);
  if (cached && cached.expiresAt > now.getTime()) return cached.value;
  try {
    const value = (await dependencies.deepStrategyEnabled(organizationId)) === true;
    deepStrategyCache.set(organizationId, {
      value,
      expiresAt: now.getTime() + DEEP_STRATEGY_CACHE_MS,
    });
    return value;
  } catch (error) {
    // Unknown opt-in is no opt-in: the call runs on the standard model. Not cached,
    // so the next call reads again.
    console.error('[ai-router] could not read the deep-strategy opt-in; using the standard model', {
      error: errorName(error),
    });
    return false;
  }
}

/**
 * The provider a platform Force pins, or null when a successful read says nothing is
 * forced. Rejects with AIUnavailableError('SETTINGS_UNAVAILABLE') when the policy is
 * unknown (never read, or the last read is too stale): callers must not treat that as
 * "nothing forced".
 */
export async function readForcedProvider(env: Env = process.env): Promise<Provider | null> {
  return FORCED_PROVIDER[(await readRoutingSettings(env)).mode];
}

export async function readRoutingSettings(env: Env = process.env, now = dependencies.now()) {
  return resolveRoutingSettings(await storedSettingsCached(now), env);
}

function errorName(error: unknown): string {
  return error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error';
}

// ---------------------------------------------------------------------------
// Circuit breaker: one per provider, in memory (per server process).
// ---------------------------------------------------------------------------

export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_WINDOW_MS = 60_000;
export const CIRCUIT_OPEN_MS = 60_000;
/** Billing and auth stops keep the provider out for longer. */
export const CIRCUIT_LONG_OPEN_MS = 600_000;

type Circuit = {
  /** Times of consecutive counted failures still inside the window. */
  failures: number[];
  /** 0 when closed; otherwise open until this time, then half-open. */
  openUntil: number;
  /** A half-open probe is in flight; everyone else is still skipped. */
  probing: boolean;
};

const circuits = new Map<Provider, Circuit>();

function circuitOf(provider: Provider): Circuit {
  let circuit = circuits.get(provider);
  if (!circuit) {
    circuit = { failures: [], openUntil: 0, probing: false };
    circuits.set(provider, circuit);
  }
  return circuit;
}

/** Whether a call may go to the provider now. Taking the half-open probe claims it. */
function circuitAdmits(provider: Provider, now: number): boolean {
  const circuit = circuits.get(provider);
  if (!circuit || circuit.openUntil === 0) return true;
  if (now < circuit.openUntil || circuit.probing) return false;
  circuit.probing = true;
  return true;
}

/** The same question without claiming the probe. */
function circuitWouldAdmit(provider: Provider, now: number): boolean {
  const circuit = circuits.get(provider);
  return !circuit || circuit.openUntil === 0 || (now >= circuit.openUntil && !circuit.probing);
}

function circuitIsOpen(provider: Provider, now: number): boolean {
  const circuit = circuits.get(provider);
  return Boolean(
    circuit && circuit.openUntil !== 0 && (now < circuit.openUntil || circuit.probing)
  );
}

type CircuitOutcome = 'success' | 'count' | 'open-long' | 'release';

function recordCircuit(provider: Provider, outcome: CircuitOutcome, now: number) {
  if (outcome === 'success') {
    circuits.delete(provider);
    return;
  }
  const circuit = circuitOf(provider);
  if (outcome === 'release') {
    // The probe ended without an answer either way (the caller aborted): let the
    // next call probe instead.
    circuit.probing = false;
    return;
  }
  if (outcome === 'open-long') {
    circuit.openUntil = Math.max(circuit.openUntil, now + CIRCUIT_LONG_OPEN_MS);
    circuit.failures = [];
    circuit.probing = false;
    return;
  }
  if (circuit.probing) {
    circuit.openUntil = now + CIRCUIT_OPEN_MS;
    circuit.failures = [];
    circuit.probing = false;
    return;
  }
  circuit.failures = [...circuit.failures.filter((at) => now - at < CIRCUIT_WINDOW_MS), now];
  if (circuit.failures.length >= CIRCUIT_FAILURE_THRESHOLD) {
    circuit.openUntil = now + CIRCUIT_OPEN_MS;
    circuit.failures = [];
  }
}

// ---------------------------------------------------------------------------
// 401 alert, deduped per provider per UTC hour in this process (the notification
// rows are also deduped per hour in the database).
// ---------------------------------------------------------------------------

const authAlertHours = new Map<Provider, string>();

function alertAuthFailure(provider: Provider, now: Date) {
  const hour = now.toISOString().slice(0, 13);
  if (authAlertHours.get(provider) === hour) return;
  authAlertHours.set(provider, hour);
  void dependencies.authAlert?.(provider, now).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// One routed call.
// ---------------------------------------------------------------------------

type SkipReason =
  | 'NOT_CONFIGURED'
  | 'CAPPED'
  | 'SPEND_UNKNOWN'
  | 'CIRCUIT_OPEN'
  /** Bedrock only receives masked prompts, and files or images cannot be masked. */
  | 'MASKING_UNSUPPORTED';
type Attempt = {
  provider: Provider;
  modelId: string;
  model: LanguageModelV3;
  /** The ledger row holding this call's reserved cost, settled or released once. */
  reservationId: string;
  callOptions: LanguageModelV3CallOptions;
};

type Planned = {
  context: RoutedCallContext;
  env: Env;
  now: Date;
  settings: RoutingSettings;
  workload: WorkloadPolicy;
  chain: Provider[];
};

async function prepareAttempt(
  provider: Provider,
  planned: Planned,
  options: LanguageModelV3CallOptions
): Promise<Attempt | { skip: SkipReason }> {
  const { env, now, settings, workload } = planned;
  if (!isRoutedProviderConfigured(provider, env)) return { skip: 'NOT_CONFIGURED' };
  if (provider === 'bedrock' && promptHasUnmaskableContent(options.prompt)) {
    // Provider and reason only: never prompt content.
    console.warn('[ai-router] skipping provider', { provider, reason: 'MASKING_UNSUPPORTED' });
    return { skip: 'MASKING_UNSUPPORTED' };
  }
  if (!circuitWouldAdmit(provider, dependencies.now().getTime())) return { skip: 'CIRCUIT_OPEN' };
  const apiKey = provider === 'bedrock' ? null : await dependencies.apiKey(provider, env);
  if (provider !== 'bedrock' && !apiKey) return { skip: 'NOT_CONFIGURED' };
  const modelId = settings.models[provider][workload.tier];
  const bounds = karachiMonthBounds(now);
  const estimate = estimateCallTokens(options);
  let reservation: SpendReservation;
  try {
    reservation = await dependencies.reserve({
      provider,
      tier: workload.tier,
      model: modelId,
      feature: planned.context.feature,
      organizationId: planned.context.organizationId,
      capUsd: settings.capsUsd[provider],
      from: bounds.from,
      to: bounds.to,
      createdAt: now,
      estimatedInputTokens: estimate.inputTokens,
      estimatedOutputTokens: estimate.outputTokens,
    });
  } catch (error) {
    // A cap that cannot be checked is not enforced by guessing: skip the provider.
    console.error('[ai-router] could not reserve provider spend; skipping provider', {
      provider,
      error: errorName(error),
    });
    return { skip: 'SPEND_UNKNOWN' };
  }
  if (!reservation.reserved) return { skip: 'CAPPED' };
  // Claimed last, so a skipped provider never holds the half-open probe.
  if (!circuitAdmits(provider, dependencies.now().getTime())) {
    await releaseReservation(provider, reservation.id);
    return { skip: 'CIRCUIT_OPEN' };
  }
  try {
    return {
      provider,
      modelId,
      // Traced here, on the concrete model, so PostHog sees the provider that was called
      // and the prompt as sent (masked for Bedrock).
      model: traceModel(
        dependencies.model({ provider, modelId, apiKey, env }),
        planned.context.trace,
        {
          provider,
          feature: planned.context.feature,
          organizationId: planned.context.organizationId,
        }
      ),
      reservationId: reservation.id,
      callOptions: callOptionsFor(provider, options),
    };
  } catch (error) {
    // A local configuration or masking error never reached the provider.
    recordCircuit(provider, 'release', dependencies.now().getTime());
    await releaseReservation(provider, reservation.id);
    throw error;
  }
}

/** Output tokens reserved for a call that sets no limit of its own. */
export const RESERVED_OUTPUT_TOKENS = 8_192;
/** Input tokens reserved for each image or file in the prompt. */
export const RESERVED_FILE_TOKENS = 4_096;

/**
 * An upper bound on one call's tokens, for its reservation.
 *
 * Input: the UTF-8 bytes of the serialized prompt and tools (byte-level tokenizers
 * never produce more tokens than bytes, whatever the script), plus a fixed allowance
 * per file. Output: the call's own limit, else RESERVED_OUTPUT_TOKENS, which the
 * router then also applies to the provider call (`callOptionsFor`), so the answer can
 * never cost more output than was reserved. The reservation is replaced by the billed
 * usage once the call ends.
 */
export function estimateCallTokens(options: LanguageModelV3CallOptions): {
  inputTokens: number;
  outputTokens: number;
} {
  let bytes = options.tools ? utf8Bytes(JSON.stringify(options.tools)) : 0;
  let files = 0;
  for (const message of options.prompt) {
    if (typeof message.content === 'string') {
      bytes += utf8Bytes(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'file') files += 1;
      else bytes += utf8Bytes(JSON.stringify(part));
    }
  }
  return {
    inputTokens: bytes + files * RESERVED_FILE_TOKENS,
    outputTokens: reservedOutputTokens(options),
  };
}

const utf8 = new TextEncoder();
const utf8Bytes = (text: string) => utf8.encode(text).length;

/** The caller's output limit, else RESERVED_OUTPUT_TOKENS. */
function reservedOutputTokens(options: LanguageModelV3CallOptions): number {
  const limit = options.maxOutputTokens;
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? Math.ceil(limit)
    : RESERVED_OUTPUT_TOKENS;
}

/**
 * Best effort: a reservation that cannot be released stays counted at its estimate,
 * which only errs toward the cap. Never throws.
 */
async function releaseReservation(provider: Provider, id: string) {
  try {
    await dependencies.release(id);
  } catch (error) {
    console.error('[ai-router] could not release a spend reservation', {
      provider,
      error: errorName(error),
    });
  }
}

/**
 * OpenAI must not retain prompts or responses; Bedrock never receives personal data.
 * Every provider gets the output limit its reservation was priced at.
 */
function callOptionsFor(
  provider: Provider,
  requested: LanguageModelV3CallOptions
): LanguageModelV3CallOptions {
  // The output limit the reservation was priced at, so the call cannot exceed it.
  const options = { ...requested, maxOutputTokens: reservedOutputTokens(requested) };
  if (provider === 'openai') {
    return {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        openai: { ...options.providerOptions?.openai, store: false },
      },
    };
  }
  if (provider === 'bedrock')
    return { ...options, prompt: maskPersonalDataInPrompt(options.prompt) };
  return options;
}

function tokenCounts(usage: LanguageModelV3Usage | undefined) {
  return {
    inputTokens: Math.max(0, usage?.inputTokens.total ?? 0),
    outputTokens: Math.max(0, usage?.outputTokens.total ?? 0),
  };
}

/** Settle the attempt's reservation to the billed usage. */
async function recordAttempt(attempt: Attempt, usage: LanguageModelV3Usage | undefined, now: Date) {
  try {
    await dependencies.settle(attempt.reservationId, tokenCounts(usage));
  } catch (error) {
    // Fail-open: paid output is never discarded because the ledger is unavailable.
    // The reservation stays counted at its estimate.
    console.error('[ai-router] could not record provider usage', {
      provider: attempt.provider,
      error: errorName(error),
    });
    return;
  }
  void dependencies.alert?.(attempt.provider, now).catch(() => undefined);
}

type Failure = { provider: Provider; error: unknown };

const FORCED_UNAVAILABLE_MESSAGE =
  'The AI provider required by the platform policy is unavailable. No other provider was used.';

function exhausted(skipped: SkipReason[], failures: Failure[], forced = false): AIUnavailableError {
  let reason: AIUnavailableReason;
  if (failures.length) reason = 'PROVIDERS_FAILED';
  else if (skipped.includes('CIRCUIT_OPEN')) reason = 'CIRCUIT_OPEN';
  else if (skipped.includes('CAPPED') || skipped.includes('SPEND_UNKNOWN')) reason = 'CAPPED';
  else reason = 'NOT_CONFIGURED';
  return new AIUnavailableError(
    reason,
    forced ? FORCED_UNAVAILABLE_MESSAGE : 'AI is currently unavailable.',
    { cause: failures.at(-1)?.error }
  );
}

function logFailure(provider: Provider, failure: ProviderFailure, next: 'retry' | 'next' | 'stop') {
  const policy = FAILURE_POLICY[failure.kind];
  const log = policy.alert === 'none' ? console.warn : console.error;
  // Kind and status only: provider messages can echo request content.
  log('[ai-router] provider attempt failed', {
    provider,
    kind: failure.kind,
    status: failure.status,
    next,
  });
}

async function plan(context: RoutedCallContext): Promise<Planned> {
  const env = context.env ?? process.env;
  const now = dependencies.now();
  const settings = await readRoutingSettings(env, now);
  if (settings.mode === 'Disabled') {
    throw new AIUnavailableError('DISABLED', 'AI is disabled by the platform routing policy.');
  }
  const deepStrategyEnabled =
    needsDeepStrategyOptIn(context.feature, context.tier) && context.organizationId
      ? await deepStrategyEnabledCached(context.organizationId, now)
      : false;
  const workload = resolveWorkload({
    feature: context.feature,
    tier: context.tier,
    deepStrategyEnabled,
    env,
  });
  return {
    context,
    env,
    now,
    settings,
    workload,
    chain: workloadChain(settings, workload, env),
  };
}

function callerAborted(context: RoutedCallContext, options: LanguageModelV3CallOptions) {
  return Boolean(options.abortSignal?.aborted || (context.turn && remainingMs(context.turn) <= 0));
}

function turnLimit(cause?: unknown) {
  return new AIUnavailableError('TURN_LIMIT', 'This turn has no model calls or time left.', {
    cause,
  });
}

/**
 * One attempt's abort signal and first-output timer. The signal joins the caller's
 * signal with the router's own timer, so the provider's request is cancelled either
 * way; `race` also settles a call that ignores its signal.
 *
 * `state()` says why the attempt was cut short: `'timeout'` is the router's own timer
 * (a transient failure: retry or fail over), `'deadline'` is the timer capped by the
 * turn's remaining time (the turn is over: no failover).
 */
type AttemptGuard = {
  signal: AbortSignal;
  state: () => 'running' | 'timeout' | 'deadline';
  race: <T>(work: PromiseLike<T>) => Promise<T>;
  /** Stop the timer once the first output has arrived (or the attempt has ended). */
  clear: () => void;
};

function attemptTimeoutError() {
  return Object.assign(new Error('The provider did not answer in time.'), {
    name: 'TimeoutError',
  });
}

function guardAttempt(
  context: RoutedCallContext,
  options: LanguageModelV3CallOptions,
  streaming: boolean
): AttemptGuard {
  const controller = new AbortController();
  const remaining = context.turn ? remainingMs(context.turn) : Number.POSITIVE_INFINITY;
  // A non-streaming call has no early first output: its deadline is the caller's own
  // signal (already joined below), bounded by the turn when there is one.
  const limit = streaming ? Math.min(ATTEMPT_FIRST_OUTPUT_TIMEOUT_MS, remaining) : remaining;
  const cappedByTurn = remaining <= limit;
  let state: 'running' | 'timeout' | 'deadline' = 'running';
  const cancel = Number.isFinite(limit)
    ? dependencies.attemptTimer(limit, () => {
        if (state !== 'running') return;
        state = cappedByTurn ? 'deadline' : 'timeout';
        controller.abort(attemptTimeoutError());
      })
    : () => undefined;
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, controller.signal])
    : controller.signal;
  return {
    signal,
    state: () => state,
    race: <T>(work: PromiseLike<T>) =>
      new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(work).then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error: unknown) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          }
        );
      }),
    clear: cancel,
  };
}

/**
 * Run one call through the chain. For each provider: one attempt, and one jittered
 * retry for a transient failure; an availability failure then hands over to the next
 * provider. Anything else (a bad request, a refusal, an unusable response, the
 * caller's abort) is thrown as is. Every attempt, retries included, spends one model
 * call from the turn.
 */
async function runChain<T>(
  planned: Planned,
  context: RoutedCallContext,
  options: LanguageModelV3CallOptions,
  run: (attempt: Attempt, options: LanguageModelV3CallOptions, guard: AttemptGuard) => Promise<T>,
  streaming: boolean
): Promise<{ attempt: Attempt; value: T }> {
  const skipped: SkipReason[] = [];
  const failures: Failure[] = [];
  for (const provider of planned.chain) {
    const attempt = await prepareAttempt(provider, planned, options);
    if ('skip' in attempt) {
      skipped.push(attempt.skip);
      continue;
    }
    const { callOptions } = attempt;
    for (let retry = 0; ; retry++) {
      if (context.turn && !claimModelCall(context.turn)) {
        // The probe (if this was one) never reached the provider.
        recordCircuit(provider, 'release', dependencies.now().getTime());
        await releaseReservation(provider, attempt.reservationId);
        throw turnLimit(failures.at(-1)?.error);
      }
      const guard = guardAttempt(context, options, streaming);
      try {
        const value = await run(attempt, { ...callOptions, abortSignal: guard.signal }, guard);
        recordCircuit(provider, 'success', dependencies.now().getTime());
        return { attempt, value };
      } catch (error) {
        const now = dependencies.now();
        // A failed or aborted attempt reports no usage, so it cannot be metered; log it.
        console.warn('[ai-router] attempt.unmetered', {
          provider,
          feature: context.feature,
          error: errorName(error),
        });
        const timer = guard.state();
        const aborted = callerAborted(context, options);
        // The router's own timer is a transient timeout; the caller's signal and the
        // turn deadline are not the provider's fault and never fail over.
        const failure: ProviderFailure =
          timer === 'timeout' && !aborted
            ? { kind: 'retryable' }
            : timer === 'deadline'
              ? { kind: 'abort' }
              : classifyProviderError(error, { callerAborted: aborted, now: now.getTime() });
        const policy = FAILURE_POLICY[failure.kind];
        if (failure.kind === 'abort') {
          recordCircuit(provider, 'release', now.getTime());
          await releaseReservation(provider, attempt.reservationId);
          if (timer === 'deadline' && !aborted) throw turnLimit(error);
          throw error;
        }
        // The provider answered: it is up, the request or the answer is the problem.
        recordCircuit(
          provider,
          policy.circuit === 'none' ? 'success' : policy.circuit,
          now.getTime()
        );
        if (!policy.failover) {
          await releaseReservation(provider, attempt.reservationId);
          throw error;
        }
        if (policy.alert === 'notify') alertAuthFailure(provider, now);

        const delay = retry === 0 ? retryDelayMs(failure, dependencies.random) : null;
        const fits =
          delay !== null &&
          !circuitIsOpen(provider, now.getTime()) &&
          (!context.turn || remainingMs(context.turn) > delay);
        if (fits) {
          logFailure(provider, failure, 'retry');
          await dependencies.sleep(delay, options.abortSignal);
          if (callerAborted(context, options)) {
            await releaseReservation(provider, attempt.reservationId);
            throw error;
          }
          continue;
        }
        logFailure(provider, failure, planned.chain.at(-1) === provider ? 'stop' : 'next');
        failures.push({ provider, error });
        await releaseReservation(provider, attempt.reservationId);
        break;
      } finally {
        guard.clear();
      }
    }
  }
  const forced = FORCED_PROVIDER[planned.settings.mode];
  const error = exhausted(skipped, failures, forced !== null);
  if (forced) await recordForcedFailure(forced, planned, context, error);
  throw error;
}

const FORCED_FAILURE_KIND: Partial<Record<AIUnavailableReason, ForcedFailureKind>> = {
  PROVIDERS_FAILED: 'UPSTREAM_ERROR',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  CAPPED: 'CAPPED',
  NOT_CONFIGURED: 'MISCONFIGURED',
};

/** One audit row per forced call that ended without an answer. Never blocks the error. */
async function recordForcedFailure(
  provider: Provider,
  planned: Planned,
  context: RoutedCallContext,
  error: AIUnavailableError
) {
  try {
    await dependencies.recordForcedFailure({
      provider,
      mode: planned.settings.mode,
      feature: context.feature,
      tier: planned.workload.tier,
      organizationId: context.organizationId,
      kind: FORCED_FAILURE_KIND[error.reason] ?? 'UPSTREAM_ERROR',
      createdAt: planned.now,
    });
  } catch (writeError) {
    console.error('[ai-router] could not record the forced-provider failure', {
      provider,
      error: errorName(writeError),
    });
  }
}

const routingMetadata = (attempt: Attempt) => ({
  devfathomRouting: { provider: attempt.provider, modelId: attempt.modelId },
});

type AnswerShape = { hasText: boolean; hasToolCall: boolean; finish: LanguageModelV3FinishReason };

/**
 * A cheap-tier answer from the small model is resent once on the standard model when
 * it is empty (no text and no tool call) or cut off. A refusal is never resent.
 */
function shouldEscalate(planned: Planned, attempt: Attempt, answer: AnswerShape): boolean {
  if (!planned.workload.escalateToStandard || planned.workload.tier !== 'cheap') return false;
  if (attempt.modelId === planned.settings.models[attempt.provider].standard) return false;
  if (answer.finish.unified === 'content-filter') return false;
  return answer.finish.unified === 'length' || (!answer.hasText && !answer.hasToolCall);
}

function escalationContext(context: RoutedCallContext): RoutedCallContext {
  return { ...context, tier: 'standard' };
}

function keepCheapAnswer(
  error: unknown,
  context: RoutedCallContext,
  options: LanguageModelV3CallOptions
) {
  if (callerAborted(context, options)) throw error;
  console.warn(
    '[ai-router] escalation to the standard model failed; keeping the small-model answer',
    {
      error: errorName(error),
      reason: error instanceof AIUnavailableError ? error.reason : undefined,
    }
  );
}

/**
 * One complete call through the chain. A provider that is unconfigured, at its cap
 * or behind an open circuit is skipped; an availability failure hands over to the
 * next. Cancellation, refusals and bad requests are never retried elsewhere.
 */
export async function routedGenerate(
  context: RoutedCallContext,
  options: LanguageModelV3CallOptions
): Promise<LanguageModelV3GenerateResult> {
  const planned = await plan(context);
  // No first-output timer: the caller's signal (and the turn) bound the whole call.
  const { attempt, value: result } = await runChain(
    planned,
    context,
    options,
    (chosen, call, guard) => guard.race(chosen.model.doGenerate(call)),
    false
  );
  await recordAttempt(attempt, result.usage, planned.now);
  const answer: LanguageModelV3GenerateResult = {
    ...result,
    providerMetadata: { ...result.providerMetadata, ...routingMetadata(attempt) },
  };
  const shape: AnswerShape = {
    hasText: result.content.some((part) => part.type === 'text' && part.text.trim() !== ''),
    hasToolCall: result.content.some((part) => part.type === 'tool-call'),
    finish: result.finishReason,
  };
  if (!shouldEscalate(planned, attempt, shape)) return answer;
  try {
    return await routedGenerate(escalationContext(context), options);
  } catch (error) {
    keepCheapAnswer(error, context, options);
    return answer;
  }
}

function meter(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  attempt: Attempt,
  planned: Planned,
  alreadyRecorded = false
) {
  return stream.pipeThrough(
    new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
      async transform(part, controller) {
        if (part.type === 'finish') {
          if (!alreadyRecorded) {
            await recordAttempt(attempt, part.usage, planned.now);
          }
          controller.enqueue({
            ...part,
            providerMetadata: { ...part.providerMetadata, ...routingMetadata(attempt) },
          });
          return;
        }
        controller.enqueue(part);
      },
    })
  );
}

async function bufferStream(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch (error) {
    parts.push({ type: 'error', error });
  } finally {
    reader.releaseLock();
  }
  return parts;
}

function replay(parts: LanguageModelV3StreamPart[]): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

/** Parts that are the answer itself; until one arrives, the provider can still be swapped. */
const OUTPUT_PARTS = new Set<LanguageModelV3StreamPart['type']>([
  'text-start',
  'text-delta',
  'reasoning-start',
  'reasoning-delta',
  'tool-input-start',
  'tool-input-delta',
  'tool-call',
  'tool-result',
  'tool-approval-request',
  'file',
  'source',
]);

/** HTTP status for Bedrock's in-stream exceptions (the event-stream frame's exception type). */
const BEDROCK_STREAM_EXCEPTION_STATUS: Record<string, number> = {
  internalServerException: 500,
  modelStreamErrorException: 424,
  serviceUnavailableException: 503,
  throttlingException: 429,
  validationException: 400,
};

/** HTTP status for Anthropic's in-stream error types. */
const ANTHROPIC_STREAM_ERROR_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

function streamFailure(error: unknown, statusCode: number, data: Record<string, unknown>) {
  return Object.assign(new Error('The provider stream failed before any output.'), {
    name: 'ProviderStreamError',
    statusCode,
    data,
    cause: error,
  });
}

/**
 * An error part as something provider-errors can classify. Providers that already
 * attach a status (OpenAI) pass through. Anthropic's error body carries its type;
 * Bedrock's exception name is only in the raw frame that precedes the error part.
 */
function streamPartError(error: unknown, lastRaw: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const candidate = error as { statusCode?: unknown; status?: unknown; type?: unknown };
  if (typeof candidate.statusCode === 'number' || typeof candidate.status === 'number') {
    return error;
  }
  if (typeof candidate.type === 'string' && candidate.type in ANTHROPIC_STREAM_ERROR_STATUS) {
    return streamFailure(error, ANTHROPIC_STREAM_ERROR_STATUS[candidate.type], { ...error });
  }
  if (lastRaw && typeof lastRaw === 'object') {
    const key = Object.keys(lastRaw).find((name) => name in BEDROCK_STREAM_EXCEPTION_STATUS);
    if (key) {
      return streamFailure(error, BEDROCK_STREAM_EXCEPTION_STATUS[key], {
        ...error,
        type: key[0].toUpperCase() + key.slice(1),
      });
    }
  }
  return error;
}

/**
 * Read a provider stream up to its first output part. An error part (or a read
 * error) before that is thrown, so the chain treats it like a failed request: a
 * provider can answer 200 and then report throttling or an outage in the stream.
 * Otherwise the buffered parts are replayed in order and the rest passes through
 * unchanged. Raw chunks the router asked for (to name Bedrock's exception) are
 * dropped unless the caller asked for them too.
 */
async function untilFirstOutput(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  guard: AttemptGuard,
  keepRaw: boolean
): Promise<ReadableStream<LanguageModelV3StreamPart>> {
  const reader = stream.getReader();
  const buffered: LanguageModelV3StreamPart[] = [];
  let lastRaw: unknown;
  let done = false;
  try {
    for (;;) {
      const next = await guard.race(reader.read());
      if (next.done) {
        done = true;
        break;
      }
      const part = next.value;
      if (part.type === 'raw') {
        lastRaw = part.rawValue;
        if (keepRaw) buffered.push(part);
        continue;
      }
      if (part.type === 'error') throw streamPartError(part.error, lastRaw);
      buffered.push(part);
      if (OUTPUT_PARTS.has(part.type) || part.type === 'finish') break;
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of buffered) controller.enqueue(part);
      if (done) controller.close();
    },
    async pull(controller) {
      if (done) return;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) {
            done = true;
            controller.close();
            return;
          }
          if (next.value.type === 'raw' && !keepRaw) continue;
          controller.enqueue(next.value);
          return;
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Streaming through the chain. Failover is possible until the provider's first
 * output part: a failed request, an error part before any output (Bedrock answers
 * 200 and then reports throttling in the stream), or no output within the attempt's
 * first-output timeout. Once output flows, an error belongs to that provider's
 * stream.
 *
 * A cheap-tier stream from the small model is read to the end inside the router
 * first, so an empty or cut-off answer can be resent on the standard model before
 * the caller sees anything.
 */
export async function routedStream(
  context: RoutedCallContext,
  options: LanguageModelV3CallOptions
): Promise<LanguageModelV3StreamResult> {
  const planned = await plan(context);
  const keepRaw = options.includeRawChunks === true;
  const { attempt, value: result } = await runChain(
    planned,
    context,
    options,
    async (chosen, call, guard) => {
      // Bedrock's raw frames name its in-stream exceptions (throttling vs. validation).
      const opened = await guard.race(
        chosen.model.doStream(
          chosen.provider === 'bedrock' ? { ...call, includeRawChunks: true } : call
        )
      );
      return { ...opened, stream: await untilFirstOutput(opened.stream, guard, keepRaw) };
    },
    true
  );
  const mayEscalate =
    planned.workload.escalateToStandard &&
    planned.workload.tier === 'cheap' &&
    attempt.modelId !== planned.settings.models[attempt.provider].standard;
  if (!mayEscalate) return { ...result, stream: meter(result.stream, attempt, planned) };

  const parts = await bufferStream(result.stream);
  const finish = parts.find((part) => part.type === 'finish');
  const failed = parts.some((part) => part.type === 'error');
  const shape: AnswerShape = {
    hasText: parts.some((part) => part.type === 'text-delta' && part.delta.trim() !== ''),
    hasToolCall: parts.some((part) => part.type === 'tool-call'),
    finish: finish?.finishReason ?? { unified: 'other', raw: undefined },
  };
  if (failed || !finish || !shouldEscalate(planned, attempt, shape)) {
    return { ...result, stream: meter(replay(parts), attempt, planned) };
  }
  await recordAttempt(attempt, finish.usage, planned.now);
  try {
    return await routedStream(escalationContext(context), options);
  } catch (error) {
    keepCheapAnswer(error, context, options);
    return { ...result, stream: meter(replay(parts), attempt, planned, true) };
  }
}

/**
 * Whether a routed call could be attempted right now: not disabled by the
 * SuperAdmin switch, and some candidate is configured, under its cap and not behind
 * an open circuit. Lets a route answer with its unavailable state before it starts
 * streaming.
 */
export async function readRoutedAvailability(
  env: Env = process.env
): Promise<{ available: true } | { available: false; reason: AIUnavailableReason }> {
  const now = dependencies.now();
  let settings: RoutingSettings;
  try {
    settings = await readRoutingSettings(env, now);
  } catch (error) {
    if (error instanceof AIUnavailableError) return { available: false, reason: error.reason };
    throw error;
  }
  if (settings.mode === 'Disabled') return { available: false, reason: 'DISABLED' };
  const bounds = karachiMonthBounds(now);
  let sawCap = false;
  let sawOpenCircuit = false;
  for (const provider of candidateChain(settings, env)) {
    if (!isRoutedProviderConfigured(provider, env)) continue;
    if (!circuitWouldAdmit(provider, now.getTime())) {
      sawOpenCircuit = true;
      continue;
    }
    let underCap = false;
    try {
      underCap =
        (await dependencies.spend(provider, bounds.from, bounds.to)) < settings.capsUsd[provider];
    } catch {
      // Unknown spend is treated as capped, as in prepareAttempt.
    }
    if (!underCap) {
      sawCap = true;
      continue;
    }
    // A secret id alone is not a reachable provider: prepareAttempt skips a keyed provider
    // whose key cannot be loaded, so the launcher must not offer it either (DEV-583).
    // The loader caches keys and failures, so this adds no per-request secret read.
    if (provider !== 'bedrock' && !(await dependencies.apiKey(provider, env))) continue;
    return { available: true };
  }
  return {
    available: false,
    reason: sawOpenCircuit ? 'CIRCUIT_OPEN' : sawCap ? 'CAPPED' : 'NOT_CONFIGURED',
  };
}

// ---------------------------------------------------------------------------
// Tenant-attributed generation (develop, #663).
// ---------------------------------------------------------------------------

type RoutedAIInput = CallSettings &
  Prompt & {
    organizationId: string;
    branchId: string;
    feature: string;
    tier?: AITier;
  };

type RoutingMetadata = { provider?: unknown; modelId?: unknown };

/**
 * Generate through the configured provider (the routed chain, or a legacy
 * explicit provider) and meter the successful call against the tenant and branch.
 *
 * Metering is deliberately fail-open: once a provider has returned paid output,
 * a telemetry outage must not discard it and cause a retry to buy it again.
 */
export async function routeAI(input: RoutedAIInput) {
  const { organizationId, branchId, feature, tier, ...settings } = input;
  const selection = createAIModel(process.env, { feature, tier, organizationId });
  const result = await generateText({
    ...settings,
    // The router owns retries (one jittered retry, then failover); SDK retries stay off.
    maxRetries: settings.maxRetries ?? 0,
    model: selection.model,
    providerOptions: selection.providerOptions,
  });

  const routed = result.providerMetadata?.devfathomRouting as RoutingMetadata | undefined;
  try {
    await recordAIUsage({
      organizationId,
      branchId,
      feature,
      provider: typeof routed?.provider === 'string' ? routed.provider : selection.provider,
      model: typeof routed?.modelId === 'string' ? routed.modelId : selection.modelId,
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    });
  } catch {
    // Best-effort telemetry only; never throw away successfully purchased output.
  }

  return result;
}

/**
 * In-memory reservations over a test's `spend` and `record` doubles, for tests that
 * replace those two but not the reservation functions: the cap is checked against
 * `spend` plus the reservations still open, and a settled call is passed to `record`.
 */
function reservationsOver(deps: RouterDependencies): RouterDependencies {
  const open = new Map<string, { request: SpendReservationRequest; estimateUsd: number }>();
  let next = 0;
  const pendingUsd = (provider: Provider) =>
    [...open.values()]
      .filter((entry) => entry.request.provider === provider)
      .reduce((sum, entry) => sum + entry.estimateUsd, 0);
  return {
    ...deps,
    reserve: async (request) => {
      const spentUsd =
        (await deps.spend(request.provider, request.from, request.to)) +
        pendingUsd(request.provider);
      const price = listPriceFor(request.provider, request.model, request.estimatedInputTokens);
      const estimateUsd = computeAIUsageCost(
        request.estimatedInputTokens,
        request.estimatedOutputTokens,
        price.input,
        price.output
      );
      if (spentUsd >= request.capUsd || spentUsd + estimateUsd > request.capUsd) {
        return { reserved: false, spentUsd };
      }
      const id = `test-reservation-${++next}`;
      open.set(id, { request, estimateUsd });
      return { reserved: true, id, estimateUsd, spentUsd };
    },
    settle: async (id, usage) => {
      const entry = open.get(id);
      if (!entry) return 0;
      open.delete(id);
      const { request } = entry;
      return deps.record({
        provider: request.provider,
        tier: request.tier,
        model: request.model,
        feature: request.feature,
        organizationId: request.organizationId,
        ...usage,
        createdAt: request.createdAt,
      });
    },
    release: async (id) => open.delete(id),
  };
}

export function __setRouterDependenciesForTests(overrides: Partial<RouterDependencies> | null) {
  const merged = overrides ? { ...defaultDependencies, ...overrides } : defaultDependencies;
  const replacesLedger = Boolean(overrides && (overrides.spend || overrides.record));
  const replacesReservations = Boolean(
    overrides && (overrides.reserve || overrides.settle || overrides.release)
  );
  dependencies = replacesLedger && !replacesReservations ? reservationsOver(merged) : merged;
  settingsCache = undefined;
  settingsFailureLoggedAt = undefined;
  settingsInFlight = undefined;
  settingsFailure = undefined;
  deepStrategyCache.clear();
  circuits.clear();
  authAlertHours.clear();
}
