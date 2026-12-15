import type { Page, Request } from '@playwright/test';

type Flight = { url: string; status: number; bytes: number; done: boolean };
type Delivery = Flight & { timingStatus: number; decoded: number };

export function completedReportRead(
  request: Pick<Request, 'failure' | 'method' | 'resourceType' | 'headers' | 'url'>,
  targets: readonly string[],
  deliveries: readonly Delivery[]
) {
  const headers = request.headers();
  if (
    request.failure()?.errorText !== 'net::ERR_ABORTED' ||
    request.method() !== 'GET' ||
    request.resourceType() !== 'fetch' ||
    headers.rsc !== '1' ||
    !headers['next-router-state-tree'] ||
    headers['next-router-prefetch'] ||
    headers['next-router-segment-prefetch']
  )
    return false;

  const url = URL.parse(request.url());
  if (!url?.searchParams.get('_rsc') || url.searchParams.getAll('_rsc').length !== 1) return false;
  url.searchParams.delete('_rsc');
  if (!targets.includes(url.href)) return false;

  const matches = deliveries.filter((delivery) => delivery.url === request.url());
  if (matches.length !== 1) return false;
  const read = matches[0];
  return (
    read.status === 200 &&
    read.timingStatus === 200 &&
    read.done &&
    Number.isSafeInteger(read.bytes) &&
    read.bytes > 0 &&
    read.bytes === read.decoded
  );
}

// Chromium can report ERR_ABORTED after React has read the entire Flight response.
// Observe the existing reader without cloning, draining or replacing the response.
// The observation lives only in this test page and only for its two Enter actions.
export async function observeReportDelivery(page: Page, paths: string[]) {
  const targets = paths.map((path) => new URL(path, page.url()).href);
  const reads = await page.evaluateHandle((expected) => {
    const records: Flight[] = [];
    const fetch = window.fetch.bind(window);
    window.fetch = (...args) => {
      const response = fetch(...args);
      void response.then(
        (res) => {
          const url = new URL(res.url);
          url.searchParams.delete('_rsc');
          if (
            !expected.includes(url.href) ||
            res.redirected ||
            !res.body ||
            res.headers.get('content-type') !== 'text/x-component'
          )
            return;
          const record = { url: res.url, status: res.status, bytes: 0, done: false };
          records.push(record);
          const getReader = res.body.getReader.bind(res.body);
          Object.defineProperty(res.body, 'getReader', {
            value(options?: { mode: 'byob' }) {
              if (options) return getReader(options);
              const reader = getReader();
              const read = reader.read.bind(reader);
              reader.read = () => {
                const result = read();
                void result.then(
                  (chunk) => {
                    if (chunk.done) record.done = true;
                    else record.bytes += chunk.value.byteLength;
                  },
                  () => {}
                );
                return result;
              };
              return reader;
            },
          });
        },
        () => {}
      );
      return response;
    };
    return records;
  }, targets);
  return async (failures: Request[]) => {
    const deliveries = await reads.evaluate((records) =>
      records.flatMap((record) =>
        (performance.getEntriesByName(record.url, 'resource') as PerformanceResourceTiming[]).map(
          (timing) => ({
            ...record,
            timingStatus: timing.responseStatus,
            decoded: timing.decodedBodySize,
          })
        )
      )
    );
    return failures
      .filter((request) => !completedReportRead(request, targets, deliveries))
      .map(
        (request) => request.method() + ' ' + request.url() + ' ' + request.failure()?.errorText
      );
  };
}
