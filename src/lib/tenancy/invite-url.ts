import 'server-only';

import { appUrl } from '@/lib/email';
import { classifyHost, isReservedHostLabel, tenantHostUrl } from './host-routing';
import type { ScopedDb } from './scoped-db';

export const INVITE_HOST_UNAVAILABLE = 'This workspace has no configured invitation host.';

// Match the platform's domain registration rules. Never parse a stored authority
// as a URL with credentials, a port, a path or a query around a different host.
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function configuredOrigin(slug: string, deploymentMode: string): string | null {
  const app = new URL(appUrl());
  const configured = process.env.PLATFORM_BASE_DOMAIN?.trim().toLowerCase() ?? '';
  const local = /^localhost(?::(\d+))?$/.exec(configured);
  const shared = deploymentMode === 'SHARED' && (local || DOMAIN.test(configured));
  const port =
    local && (app.hostname === 'localhost' || app.hostname.endsWith('.localhost')) ? app.port : '';

  if (
    shared &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) &&
    slug.length <= 63 &&
    !isReservedHostLabel(slug)
  ) {
    const tenant = tenantHostUrl(slug, '');
    if (tenant) {
      const url = new URL(tenant);
      const route = classifyHost(url.hostname);
      if (route.kind === 'tenant' && route.slug === slug && DOMAIN.test(url.hostname)) {
        if (local) url.port = port || local[1] || '';
        return url.origin;
      }
    }
  }

  // Token acceptance on a shared application identifies the workspace by hash.
  // Never assume an arbitrary configured application belongs to this workspace.
  if (!app.username && !app.password && classifyHost(app.hostname).kind === 'shared') {
    return app.origin;
  }
  // A legacy slug may not be a DNS label. Local development still has the
  // reserved shared application even when the configured app is another slug.
  if (shared && local) {
    const url = new URL('http://app.localhost');
    url.port = port || local[1] || '';
    return url.origin;
  }
  return null;
}

/** Resolve before issuing a token. No request headers or platform-scope reads. */
export async function tenantInviteOrigin(db: ScopedDb, organizationId: string) {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: {
      slug: true,
      deploymentMode: true,
      domains: {
        where: { organizationId, kind: 'APP', verificationStatus: 'VERIFIED' },
        orderBy: [{ isPrimary: 'desc' }, { host: 'asc' }],
        select: { host: true },
      },
    },
  });
  if (!organization) return null;
  for (const { host } of organization.domains) {
    if (!DOMAIN.test(host) || host.endsWith('.localhost')) continue;
    // Slug lookup precedes custom domains, even for a verified domain.
    const route = classifyHost(host);
    if (route.kind === 'tenant' && (!route.slug || route.slug === organization.slug)) {
      return `https://${host}`;
    }
  }
  return configuredOrigin(organization.slug, organization.deploymentMode);
}
