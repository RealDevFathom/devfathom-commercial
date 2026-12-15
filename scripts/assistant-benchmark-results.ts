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
  const fallback = (r: MeasuredCase) =>
    [...r.steps, ...(r.answerer ? [r.answerer] : [])].some(
      (s) => s.provider !== r.candidate.provider || s.modelId !== r.candidate.modelId
    );
  const successes = cases.filter((r) => r.passed && r.answerer && !fallback(r)).length;
  const durations = cases.map((r) => r.elapsedMs).sort((a, b) => a - b);
  return {
    successes,
    total: cases.length,
    taskSuccess: successes / cases.length,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1],
    fallbackRate: cases.filter(fallback).length / cases.length,
    costPerSuccessUsd:
      successes && cases.every((r) => r.costUsd !== null)
        ? cases.reduce((sum, r) => sum + r.costUsd!, 0) / successes
        : null,
  };
}
