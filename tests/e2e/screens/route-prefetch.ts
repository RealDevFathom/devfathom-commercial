import type { Page, Request } from '@playwright/test';

// The production router cancels speculative route reads when links leave the viewport.
// Keep real navigation, required data, HTTP failures and any non-abort network errors.
export function canceledRoutePrefetch(
  source: string,
  request: Pick<Request, 'failure' | 'method' | 'resourceType' | 'headers' | 'url'>
) {
  if (
    request.failure()?.errorText !== 'net::ERR_ABORTED' ||
    request.method() !== 'GET' ||
    request.resourceType() !== 'fetch'
  )
    return false;
  const url = new URL(request.url());
  const current = new URL(source);
  if (!url.searchParams.has('_rsc')) return false;
  // The stock expiry board's printable view uses the current path with a different query.
  url.searchParams.delete('_rsc');
  url.searchParams.sort();
  current.searchParams.sort();
  const headers = request.headers();
  return (
    url.origin === current.origin &&
    (url.pathname !== current.pathname || url.search !== current.search) &&
    !url.pathname.startsWith('/api/') &&
    headers.rsc === '1' &&
    ['1', '2', '3'].includes(headers['next-router-prefetch'] ?? '')
  );
}

// A link can finish navigating before the browser reports that its earlier
// prefetch was canceled. Compare with the page that initiated the request.
export function watchRequestFailures(page: Page, record: (request: Request) => void) {
  const sources = new WeakMap<Request, string>();
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch') sources.set(request, page.url());
  });
  page.on('requestfailed', (request) => {
    if (!canceledRoutePrefetch(sources.get(request) ?? page.url(), request)) record(request);
  });
}
