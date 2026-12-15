import { admittedBranchIds } from '@/lib/pharmacy/branch-admission';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { recordAIUsage } from './spend';

type StepUsage = {
  usage?: { inputTokens?: number | undefined; outputTokens?: number | undefined };
  providerMetadata?: Record<string, unknown> | undefined;
};

/**
 * Tenant metering for Ask Fathom (`ai_usage`, per organisation and branch), written once per
 * completed model step so a turn that later times out or is aborted still records the steps
 * it finished. Attributed to the first active branch the person is admitted to. Fail-open:
 * metering trouble never breaks an answer.
 */
export function createAssistantUsageRecorder(input: {
  organizationId: string;
  userId: string;
  db: ScopedDb;
  feature: string;
  fallback: { provider: string; model: string };
}) {
  let branchId: Promise<string | null> | undefined;
  const resolveBranch = () =>
    (branchId ??= admittedBranchIds(input.db, {
      organizationId: input.organizationId,
      actorId: input.userId,
    })
      .then((ids) => [...ids].sort()[0] ?? null)
      .catch(() => null));

  return async function recordStep(step: StepUsage): Promise<void> {
    try {
      const branch = await resolveBranch();
      if (!branch) return;
      const routed = step.providerMetadata?.devfathomRouting as
        { provider?: unknown; modelId?: unknown } | undefined;
      await recordAIUsage({
        organizationId: input.organizationId,
        branchId: branch,
        feature: input.feature,
        provider: typeof routed?.provider === 'string' ? routed.provider : input.fallback.provider,
        model: typeof routed?.modelId === 'string' ? routed.modelId : input.fallback.model,
        inputTokens: Math.max(0, step.usage?.inputTokens ?? 0),
        outputTokens: Math.max(0, step.usage?.outputTokens ?? 0),
      });
    } catch {
      console.error('ASSISTANT_USAGE_RECORD_FAILED');
    }
  };
}
