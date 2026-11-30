import { walletLogo } from '@/lib/wallet/logo';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveOrganizationForRequest, isTenantLifecycleAccessible } from '@/lib/tenancy/host';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { WALLET_CLASS_SUFFIX_PATTERN } from '@/lib/wallet/google';

export async function GET(request: Request, context: { params: Promise<{ suffix: string }> }) {
  const { suffix } = await context.params;
  if (!WALLET_CLASS_SUFFIX_PATTERN.test(suffix)) return new Response(null, { status: 404 });
  const org = await resolveOrganizationForRequest(request);
  if (!org || !isTenantLifecycleAccessible(org.status)) return new Response(null, { status: 404 });
  const config = await withTenantDb(org.id, async (db) => {
    const grant = await resolveOrganizationEntitlements(org.id, db);
    const requiredModule =
      org.vertical === 'PHARMACY'
        ? 'pharmacy-crm'
        : org.vertical === 'RESTAURANT'
          ? 'restaurant-loyalty'
          : null;
    if (!requiredModule || !hasModule(grant, requiredModule)) return null;
    const design = await db.walletTenantConfig.findFirst({
      where: { organizationId: org.id, googleClassSuffix: suffix, enabled: true },
      select: { logoPng: true, logoFileId: true },
    });
    return design && { logoPng: await walletLogo(db, org.id, design) };
  });
  if (!config) return new Response(null, { status: 404 });
  const bytes = config.logoPng ?? (await readFile(join(process.cwd(), 'public/favicon.png')));
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
