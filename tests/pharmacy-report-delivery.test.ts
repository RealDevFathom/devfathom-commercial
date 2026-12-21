// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { completedReportRead } from './e2e/screens/report-delivery';

type Read = Parameters<typeof completedReportRead>[0];
type Delivery = Parameters<typeof completedReportRead>[2][number];
const target =
  'http://127.0.0.1:4331/pharmacy/reports/operations?branch=b&from=2026-09-02&to=2026-09-03';
const url = target + '&_rsc=flight';
const request: Read = {
  url: () => url,
  method: () => 'GET',
  resourceType: () => 'fetch',
  headers: () => ({ rsc: '1', 'next-router-state-tree': 'tree' }),
  failure: () => ({ errorText: 'net::ERR_ABORTED' }),
};
const delivery: Delivery = {
  url,
  status: 200,
  timingStatus: 200,
  bytes: 453,
  decoded: 453,
  done: true,
};

describe('report navigation delivery', () => {
  it('accepts only one complete, nonempty reader and browser timing match', () => {
    expect(completedReportRead(request, [target], [delivery])).toBe(true);
    expect(completedReportRead(request, [target], [])).toBe(false);
    expect(completedReportRead(request, [target], [delivery, delivery])).toBe(false);
  });

  const invalid: [string, Partial<Delivery>][] = [
    ['partial stream', { done: false }],
    ['short read', { bytes: 452 }],
    ['empty body', { bytes: 0, decoded: 0 }],
    ['malformed byte count', { bytes: NaN, decoded: NaN }],
    ['forbidden', { status: 403 }],
    ['failed timing', { timingStatus: 500 }],
    ['another request', { url: target + '&_rsc=other' }],
  ];
  it.each(invalid)('does not excuse a %s', (_, change) => {
    expect(completedReportRead(request, [target], [{ ...delivery, ...change }])).toBe(false);
  });

  it.each([
    'not a URL',
    target,
    target + '&_rsc=',
    url + '&_rsc=other',
    url.replace('branch=b', 'branch=c'),
    url.replace('operations', 'other'),
    url.replace('127.0.0.1', 'localhost'),
  ])('refuses an unrelated or malformed URL %s even with matching bytes', (other) => {
    expect(
      completedReportRead({ ...request, url: () => other }, [target], [{ ...delivery, url: other }])
    ).toBe(false);
  });

  const errors: [string, Partial<Read>][] = [
    ['real network error', { failure: () => ({ errorText: 'net::ERR_FAILED' }) }],
    ['denied access', { failure: () => ({ errorText: 'net::ERR_ACCESS_DENIED' }) }],
    ['document', { resourceType: () => 'document' }],
    ['form', { method: () => 'POST' }],
    ['unmarked data read', { headers: () => ({}) }],
    ['prefetch', { headers: () => ({ ...request.headers(), 'next-router-prefetch': '1' }) }],
  ];
  it.each(errors)('preserves the %s failure', (_, change) => {
    expect(completedReportRead({ ...request, ...change }, [target], [delivery])).toBe(false);
  });
});
