import { classifyHost, tenantHostUrl } from '@/lib/tenancy/host-routing';

export const shopKeyPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function storeAddress(slug: string, key: string, authority: string | null) {
  if (!shopKeyPattern.test(key) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return null;
  const path = '/shop/' + key;
  const local = authority?.match(/^(?:[a-z0-9-]+\.)?localhost(:\d{1,5})?$/);
  const url = local
    ? 'http://' + slug + '.localhost' + (local[1] ?? '') + path
    : tenantHostUrl(slug, path);
  if (!url) return null;
  const host = classifyHost(new URL(url).hostname);
  return host.kind === 'tenant' && host.slug === slug ? url : null;
}
