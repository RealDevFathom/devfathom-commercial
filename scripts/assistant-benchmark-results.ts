import type { Answerer } from './assistant-eval-turn';

export type MeasuredCase = {
  id: string;
  candidate: Answerer;
  answerer: Answerer | null;
  steps: Answerer[];
  passed: boolean;
  failure?: string;
  elapsedMs: number;
  /** Includes unsuccessful attempts. Null when any attempt has unknown charges. */
  costUsd: number | null;
};

export function summarizeCases(cases: readonly MeasuredCase[]) {
  if (!cases.length) throw new Error('Expected measured cases');
  const hasModelId = (route: Answerer | null) => Boolean(route?.modelId?.trim());
  const missingAnswererModelId: string[] = [];
  const unknownCost: string[] = [];
  let successes = 0;
  let fallbacks = 0;
  let knownCostUsd = 0;
  for (const row of cases) {
    const routes = row.answerer ? [...row.steps, row.answerer] : row.steps;
    // An absent model ID proves neither candidate success nor a switch to another model.
    const fallback = routes.some(
      (route) =>
        route.provider !== row.candidate.provider ||
        (hasModelId(route) && route.modelId !== row.candidate.modelId)
    );
    if (fallback) fallbacks++;
    if (!hasModelId(row.answerer)) missingAnswererModelId.push(row.id);
    else if (row.passed && !fallback && row.steps.every(hasModelId)) successes++;

    if (row.costUsd === null || !Number.isFinite(row.costUsd)) unknownCost.push(row.id);
    else knownCostUsd += row.costUsd;
  }
  const durations = cases.map((r) => r.elapsedMs).sort((a, b) => a - b);
  return {
    successes,
    total: cases.length,
    taskSuccess: successes / cases.length,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1],
    fallbackRate: fallbacks / cases.length,
    costPerSuccessUsd: successes && !unknownCost.length ? knownCostUsd / successes : null,
    evidenceGaps: { missingAnswererModelId, unknownCost },
  };
}
