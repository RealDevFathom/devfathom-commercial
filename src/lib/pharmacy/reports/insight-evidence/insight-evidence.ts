import 'server-only';

import { z } from 'zod';
import {
  PHARMACY_METRIC_CONTRACT,
  validatePharmacyReportFilters,
  type PharmacyMetricContract,
  type PharmacyReportFilters,
  type readPharmacyOwnerCommandCentre,
} from '@/lib/pharmacy/reports';

type Report = Awaited<ReturnType<typeof readPharmacyOwnerCommandCentre>>;
type Scope = Pick<PharmacyReportFilters, 'branchIds' | 'from' | 'to'> & { organizationId: string };

export type InsightSnapshot = Scope & {
  /** Opaque identifier unique to this authorized read, even when metric keys repeat. */
  ref: string;
  freshness: Pick<Report['freshness'], 'status' | 'asOf'>;
  measures: ReadonlyArray<{
    metricKey: keyof Report['metrics'];
    value: number | null;
    sampleSize: number;
  }>;
};

export type InsightRequest = Scope & {
  now: Date;
  maxAgeMs: number;
  minimumSampleSize: number;
  permissions: readonly PharmacyMetricContract['permission'][];
  permittedLinks: readonly string[];
};

const suggestion = z.strictObject({
  kind: z.literal('review'),
  snapshotRef: z.string().min(1).max(128),
  metricKey: z.string().min(1).max(128),
});

function matchesScope(snapshot: Scope, request: Scope) {
  try {
    validatePharmacyReportFilters(request);
  } catch {
    return false;
  }
  const branches = new Set(request.branchIds);
  return (
    request.organizationId.trim() !== '' &&
    snapshot.organizationId === request.organizationId &&
    snapshot.from === request.from &&
    snapshot.to === request.to &&
    branches.size === request.branchIds.length &&
    snapshot.branchIds.length === branches.size &&
    snapshot.branchIds.every((id) => id.trim() !== '' && branches.delete(id))
  );
}

/** Only raw comes from the mock. The caller supplies the scoped read and current access policy.
 * A suggestion may select a metric for human review. It cannot supply figures, prose or URLs.
 */
export function resolveInsightSuggestion(
  raw: unknown,
  snapshot: InsightSnapshot,
  request: InsightRequest
) {
  const parsed = suggestion.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.snapshotRef !== snapshot.ref ||
    !matchesScope(snapshot, request)
  )
    return null;

  const { status, asOf } = snapshot.freshness;
  if (status !== 'CURRENT' || !z.iso.datetime().safeParse(asOf).success) return null;
  const age = request.now.getTime() - Date.parse(asOf);
  if (!Number.isSafeInteger(request.maxAgeMs) || !(age >= 0 && age <= request.maxAgeMs))
    return null;

  const metric = PHARMACY_METRIC_CONTRACT.find(({ key }) => key === parsed.data.metricKey);
  // The report marks safetyQueue as organization-wide in metricScopes despite its catalog label.
  if (
    !metric?.source ||
    metric.scope === 'organization' ||
    metric.key === 'safetyQueue' ||
    !request.permissions.includes('reports:operational') ||
    !request.permissions.includes(metric.permission) ||
    !metric.drillThrough ||
    !request.permittedLinks.includes(metric.drillThrough)
  )
    return null;

  const matches = snapshot.measures.filter(({ metricKey }) => metricKey === metric.key);
  if (matches.length !== 1) return null;
  const [measure] = matches;
  if (
    measure.value === null ||
    !Number.isSafeInteger(measure.value) ||
    !Number.isSafeInteger(request.minimumSampleSize) ||
    request.minimumSampleSize < 1 ||
    !Number.isSafeInteger(measure.sampleSize) ||
    measure.sampleSize < request.minimumSampleSize
  )
    return null;
  return {
    kind: parsed.data.kind,
    metricKey: measure.metricKey,
    value: measure.value,
    sampleSize: measure.sampleSize,
    definition: metric.definition,
    source: metric.source,
    scope: metric.scope,
    branchIds: [...snapshot.branchIds],
    period: { from: request.from, to: request.to },
    asOf: snapshot.freshness.asOf,
    drillThrough: metric.drillThrough,
  };
}
