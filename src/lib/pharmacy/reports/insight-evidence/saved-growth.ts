import 'server-only';

import { prepareGrowthInput, validateGrowthOutput } from '@/lib/ai/growth-recommendations';
import type { GrowthInsightRow } from '@/lib/pharmacy/growth-insights';

/**
 * Growth snapshots use cohort-specific facts and exclusive cutoffs, not report totals.
 * Reapply the original privacy threshold before resolving any saved references.
 * The caller has already restricted the history read to the authorized tenant and branch.
 */
export function savedGrowthEvidence(row: GrowthInsightRow): GrowthInsightRow {
  const snapshot = prepareGrowthInput(row.snapshot);
  if (snapshot.vertical !== 'PHARMACY') throw new Error('Expected pharmacy evidence.');
  if (row.status !== 'READY') return { ...row, snapshot, output: null };
  try {
    return { ...row, snapshot, output: validateGrowthOutput(row.output, snapshot) };
  } catch {
    // Keep verified facts visible, but never renumber decisions by dropping a single suggestion.
    return { ...row, snapshot, output: null, status: 'INVALID', failureCode: 'OUTPUT' };
  }
}
