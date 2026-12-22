import { describe, expect, it } from 'vitest';

import {
  resolveInsightSuggestion,
  type InsightRequest,
  type InsightSnapshot,
} from './insight-evidence';

const scope = {
  organizationId: 'example-pharmacy',
  branchIds: ['east', 'west'],
  from: '2026-10-01',
  to: '2026-10-07',
};
const sales = { metricKey: 'salesMinor', value: 0, sampleSize: 10 } as const;
const snapshot: InsightSnapshot = {
  ...scope,
  ref: 'snapshot-a',
  freshness: { status: 'CURRENT', asOf: '2026-10-08T12:00:00Z' },
  measures: [sales],
};
const request: InsightRequest = {
  ...scope,
  now: new Date('2026-10-08T12:01:00Z'),
  maxAgeMs: 60_000,
  minimumSampleSize: 10,
  permissions: ['reports:operational', 'reports:financial'],
  permittedLinks: ['/pharmacy/reports/operations?section=sales'],
};
const review = { kind: 'review', snapshotRef: snapshot.ref, metricKey: sales.metricKey };

describe('offline pharmacy report suggestions', () => {
  it('preserves measured zero at the sample and age boundaries', () => {
    expect(resolveInsightSuggestion(review, snapshot, request)).toMatchObject({
      metricKey: 'salesMinor',
      value: 0,
      sampleSize: 10,
      asOf: snapshot.freshness.asOf,
      period: { from: scope.from, to: scope.to },
      branchIds: scope.branchIds,
      drillThrough: request.permittedLinks[0],
    });
  });

  it.each([
    { organizationId: 'different-pharmacy' },
    { branchIds: ['west'] },
    { branchIds: ['west', 'west'] },
    { from: '2026-09-30' },
    { to: '2026-10-08' },
    { maxAgeMs: 59_999 },
    { minimumSampleSize: 11 },
    { permissions: ['reports:operational'] },
    { permittedLinks: ['/pharmacy/reports?section=profit'] },
  ] satisfies Partial<InsightRequest>[])('withholds evidence outside %j', (change) => {
    expect(resolveInsightSuggestion(review, snapshot, { ...request, ...change })).toBeNull();
  });

  it.each([
    { metricKey: 'madeUp' },
    { metricKey: 'refundsMinor' },
    { snapshotRef: 'old-snapshot' },
    { value: 10000 },
    { link: 'https://example.invalid' },
    { kind: 'apply' },
    { text: 'Change the price and send a message.' },
  ])('refuses untrusted suggestion fields %j', (change) => {
    expect(resolveInsightSuggestion({ ...review, ...change }, snapshot, request)).toBeNull();
  });

  it('uses only the selected aggregate and its registered description and destination', () => {
    const result = resolveInsightSuggestion(
      review,
      {
        ...snapshot,
        measures: [
          { metricKey: 'refundsMinor', value: 900, sampleSize: 12 },
          { ...sales, value: Number.MAX_SAFE_INTEGER },
        ],
      },
      { ...request, branchIds: ['west', 'east'] }
    );
    expect(result).toEqual({
      kind: 'review',
      metricKey: 'salesMinor',
      value: Number.MAX_SAFE_INTEGER,
      sampleSize: sales.sampleSize,
      definition: expect.any(String),
      source: 'pharmacy_sales + pharmacy_sale_lines',
      scope: 'selected branches and business dates',
      branchIds: snapshot.branchIds,
      period: { from: scope.from, to: scope.to },
      asOf: snapshot.freshness.asOf,
      drillThrough: request.permittedLinks[0],
    });
  });

  it.each([
    { measures: [] },
    { measures: [sales, sales] },
    { measures: [{ ...sales, value: null }] },
    { measures: [{ ...sales, value: 1.5 }] },
    { measures: [{ ...sales, value: Number.MAX_SAFE_INTEGER + 1 }] },
    { measures: [{ ...sales, sampleSize: NaN }] },
    { measures: [{ ...sales, sampleSize: 10.1 }] },
    { branchIds: ['west', 'west'] },
    { freshness: { ...snapshot.freshness, asOf: '2026-10-08T12:01:01Z' } },
    { freshness: { ...snapshot.freshness, asOf: 'unknown' } },
  ])('rejects ambiguous or unusable evidence %j', (change) => {
    expect(resolveInsightSuggestion(review, { ...snapshot, ...change }, request)).toBeNull();
  });

  it.each([
    { from: '2026-09-31' },
    { from: '2026-10-08' },
    { branchIds: [] },
    { branchIds: [''] },
    { organizationId: ' ' },
  ])('rejects invalid scope even when both sides agree %j', (change) => {
    expect(
      resolveInsightSuggestion(review, { ...snapshot, ...change }, { ...request, ...change })
    ).toBeNull();
  });

  it.each([
    { minimumSampleSize: 0 },
    { minimumSampleSize: NaN },
    { maxAgeMs: Infinity },
    { now: new Date(NaN) },
    { permissions: ['reports:financial'] },
  ] satisfies Partial<InsightRequest>[])('rejects invalid or incomplete policy %j', (change) => {
    expect(resolveInsightSuggestion(review, snapshot, { ...request, ...change })).toBeNull();
  });

  it.each(['safetyQueue', 'openRecalls', 'accountsReceivableMinor'] as const)(
    'does not present organization-wide or unasserted %s as branch evidence',
    (metricKey) => {
      expect(
        resolveInsightSuggestion(
          { ...review, metricKey },
          { ...snapshot, measures: [{ ...sales, metricKey }] },
          {
            ...request,
            permittedLinks: [
              '/pharmacy/pharmacist-queue',
              '/pharmacy/inventory',
              '/pharmacy/finance',
            ],
          }
        )
      ).toBeNull();
    }
  );
});
