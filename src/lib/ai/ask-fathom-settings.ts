import 'server-only';

import {
  AIUnavailableError,
  readAIProviderReadiness,
  type AIProviderReadiness,
} from '@/lib/ai/provider';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

type Env = Record<string, string | undefined>;

export type AskFathomSettings = {
  organizationId: string;
  askFathomEnabled: boolean;
  /** A demo workspace never gets chat: an isolation and cost rule, not a setting. */
  isDemo?: boolean;
};

/**
 * Company switch first, then the demo rule (not something an administrator can change): an administrator can act on it; provider setup is an operator task.
 * AI_UNAVAILABLE: the routed chain is configured but cannot answer now (SuperAdmin switch
 * set to Disabled, or every candidate provider at its monthly cap).
 */
export type AskFathomUnavailableReason =
  'COMPANY_DISABLED' | 'DEMO_WORKSPACE' | 'AI_NOT_CONFIGURED' | 'AI_UNAVAILABLE';

export type RoutedAvailability = { available: true } | { available: false; reason: string };

export type AskFathomAvailability = AskFathomSettings & {
  available: boolean;
  unavailableReason: AskFathomUnavailableReason | null;
};

/** Read current chat policy from the tenant database, never a session or cache. */
export async function readAskFathomSettings(
  db: Pick<ScopedDb, 'organization'>,
  organizationId: string
): Promise<AskFathomSettings | null> {
  if (!organizationId) return null;
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, askFathomEnabled: true, isDemo: true },
  });
  if (organization?.id !== organizationId || typeof organization.askFathomEnabled !== 'boolean') {
    return null;
  }
  return {
    organizationId,
    askFathomEnabled: organization.askFathomEnabled,
    isDemo: organization.isDemo === true,
  };
}

/** Combine company policy with provider readiness. Every Ask Fathom gate derives from this. */
export function askFathomAvailability(
  settings: AskFathomSettings,
  provider: AIProviderReadiness,
  routed?: RoutedAvailability | null
): AskFathomAvailability {
  const unavailableReason: AskFathomUnavailableReason | null = !settings.askFathomEnabled
    ? 'COMPANY_DISABLED'
    : settings.isDemo === true
      ? 'DEMO_WORKSPACE'
      : !provider.ready
        ? 'AI_NOT_CONFIGURED'
        : routed && !routed.available
          ? 'AI_UNAVAILABLE'
          : null;
  return {
    organizationId: settings.organizationId,
    askFathomEnabled: settings.askFathomEnabled,
    available: unavailableReason === null,
    unavailableReason,
  };
}

/**
 * The one availability check shared by `organizationAdmin.askFathomSettings` (which
 * enables the launcher) and `POST /api/assistant` (which answers), so they cannot disagree.
 * `provider` names missing settings for server logs; it never reaches the client.
 */
export async function readAskFathomAvailability(
  db: Pick<ScopedDb, 'organization'>,
  organizationId: string,
  env: Env = process.env
): Promise<{
  availability: AskFathomAvailability;
  provider: AIProviderReadiness;
  routed: RoutedAvailability | null;
} | null> {
  const settings = await readAskFathomSettings(db, organizationId);
  if (!settings) return null;
  const provider = await readProviderReadiness(env);
  const routed = await readRoutedAvailabilityFor(provider, env);
  return { availability: askFathomAvailability(settings, provider, routed), provider, routed };
}

/**
 * Provider readiness as the router will use it: under a platform Force only the forced
 * provider counts, so AI_PROVIDER_ORDER cannot make a forced provider look unavailable.
 */
export async function readProviderReadiness(env: Env = process.env): Promise<AIProviderReadiness> {
  const base = readAIProviderReadiness(env);
  if (base.ready) return base;
  // Readiness only widens when a Force is known; an unreadable policy keeps the base
  // (not ready) answer. The call path itself fails closed on the same condition.
  const forced = await (await import('./router')).readForcedProvider(env).catch(() => null);
  return forced ? readAIProviderReadiness(env, forced) : base;
}

/**
 * The routed chain's live state (SuperAdmin switch and monthly caps), or null when the
 * routed chain is not the selected provider. Loaded lazily so this module stays light.
 */
export async function readRoutedAvailabilityFor(
  provider: AIProviderReadiness,
  env: Env = process.env
): Promise<RoutedAvailability | null> {
  if (!provider.ready) return null;
  const router = await import('./router');
  if (provider.provider === 'auto') return router.readRoutedAvailability(env);
  // A legacy AI_PROVIDER selector: the call path reads the same platform policy first and
  // fails closed when it is unreadable, and a Force sends the call to the routed chain.
  // Mirror both here. The read is the router's shared cached read, so this adds no query.
  let forced: Awaited<ReturnType<typeof router.readForcedProvider>>;
  try {
    forced = await router.readForcedProvider(env);
  } catch (error) {
    if (error instanceof AIUnavailableError) {
      return { available: false, reason: error.reason };
    }
    throw error;
  }
  return forced ? router.readRoutedAvailability(env) : null;
}

/** Server-side diagnostic for an unconfigured provider: setting names only, never values. */
export function logAIProviderUnavailable(event: string, provider: AIProviderReadiness) {
  if (provider.ready) return;
  console.error(event, {
    reason: provider.reason,
    provider: provider.provider,
    missing: provider.missing,
    invalid: provider.invalid,
  });
}
