import 'server-only';
import { resolveOrganizationEntitlements } from '@/lib/entitlements';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import {
  resolveExplicitOrganizationByHost,
  TENANT_HOST_HEADER,
  type TenantOrganization,
} from '@/lib/tenancy/host';
import { classifyHost } from '@/lib/tenancy/host-routing';
import { createTenantDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import { listShopPacks } from './listings';
import { shopKeyPattern } from './address';
import { asShopOwner, families, shopLicensed } from './settings';

export type ShopParams = Record<string, string | string[] | undefined>;
function readFilters(params: ShopParams) {
  const { branch = '', q = '', family = '', pack = '', page = '1' } = params;
  if (
    typeof branch !== 'string' ||
    typeof q !== 'string' ||
    typeof family !== 'string' ||
    typeof pack !== 'string' ||
    typeof page !== 'string' ||
    !/^[a-zA-Z0-9_-]{0,128}$/.test(branch) ||
    !/^[a-zA-Z0-9_-]{0,128}$/.test(pack) ||
    q.length > 80 ||
    /\p{Cc}/u.test(q) ||
    !/^\d{1,4}$/.test(page) ||
    Number(page) < 1 ||
    (family && !families.some((f) => f.value === family))
  )
    return null;
  return { branch, search: q.trim(), family, pack, page: Number(page) };
}

async function catalogue(
  db: ScopedDb,
  org: TenantOrganization,
  params: ShopParams,
  scope: { preview: true } | { preview: false; key: string }
) {
  const filters = readFilters(params);
  if (!filters) return null;
  const shop = await db.pharmacyShop.findUnique({ where: { organizationId: org.id } });
  if (!shop || (!scope.preview && (!shop.enabled || shop.shopKey !== scope.key))) return null;
  const defaultPreview = scope.preview && !shop.enabled && !shop.revision && !shop.branchIds.length;
  const branches = await db.pharmacyBranch.findMany({
    where: {
      organizationId: org.id,
      active: true,
      ...(!defaultPreview && { id: { in: shop.branchIds } }),
    },
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  if (defaultPreview && branches.length !== 1) return null;
  const branchId = filters.branch || branches[0]?.id;
  if (!branchId || !branches.some((b) => b.id === branchId)) return null;
  const { pack, search, family, page } = filters;
  if (family && shop.hiddenFamilies.includes(family)) return null;
  const listing = await listShopPacks(
    db,
    { organizationId: org.id, branchId },
    {
      ...(pack ? { pack, page: 1 } : { search, family: family || undefined, page }),
      hiddenMedicineIds: shop.hiddenMedicineIds,
      hiddenFamilies: shop.hiddenFamilies,
    }
  );
  if (pack && !listing.items.length) return null;
  return {
    preview: scope.preview,
    revision: shop.revision,
    basePath: scope.preview ? '/pharmacy/settings/online-store/preview' : '/shop/' + scope.key,
    name: shop.shopName || org.displayName,
    currency: org.currency,
    branches,
    branchId,
    families: families.filter((f) => !shop.hiddenFamilies.includes(f.value)),
    search,
    family,
    pack,
    page,
    hasMore: listing.hasMore,
    // Keep internal medicine keys out of the serialized client props.
    items: listing.items.map((item) => ({
      packLevelId: item.packLevelId,
      productName: item.productName,
      brandName: item.brandName,
      presentation: item.presentation,
      packLabel: item.packLabel,
      unitsPerPack: item.unitsPerPack,
      unitPriceMinor: item.unitPriceMinor,
      availablePacks: item.availablePacks,
      family: item.family,
      prescriptionNeeded: item.prescriptionNeeded,
    })),
    // Never carry a basket into another shop, branch, or publication revision.
    scopeKey: [shop.shopKey, branchId, shop.revision].join(':'),
  };
}

export async function previewCatalogue(ctx: TRPCContext, params: ShopParams) {
  const org = ctx.organization;
  if (!org) return null;
  return asShopOwner(ctx, (db) => catalogue(db, org, params, { preview: true }));
}

/** Only the exact hosted tenant path can serve this catalogue. No workspace
 * domain claims, fallback organization, staff cookies or query tenant IDs. */
export async function publicCatalogue(request: Request, key: string, params: ShopParams) {
  if (!shopKeyPattern.test(key) || !readFilters(params)) return null;
  const org = await resolvePublicShop(request, key);
  if (!org) return null;
  // Keep exclusions, branch visibility, prices and stock quotes on the same
  // snapshot even if the owner edits the shop between catalogue queries.
  return withTenantDb(org.id, (db) => catalogue(db, org, params, { preview: false, key }), {
    isolationLevel: 'RepeatableRead',
  });
}

/** The public catalogue and checkout must resolve the same licensed tenant. */
export async function resolvePublicShop(request: Request, key: string) {
  if (!shopKeyPattern.test(key)) return null;
  const host = classifyHost(request.headers.get(TENANT_HOST_HEADER));
  if (host.kind !== 'tenant' || !host.slug || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(host.slug))
    return null;
  if (!(await rateLimit('pharmacy-shop:ip:' + clientIp(request), 90, 60_000)).ok) return null;
  const org = await resolveExplicitOrganizationByHost(host.host);
  if (
    !org ||
    org.slug !== host.slug ||
    org.vertical !== 'PHARMACY' ||
    org.isDemo ||
    !['ACTIVE', 'GRACE'].includes(org.status)
  )
    return null;
  if (!(await rateLimit('pharmacy-shop:tenant:' + org.id, 1200, 60_000)).ok) return null;
  // A commercial licence check can use a separate platform connection.
  // Run it without holding a tenant transaction. Recheck publication and
  // the exact shop key inside the catalogue transaction before reading stock.
  const tenant = createTenantDb(org.id);
  const enabled = await tenant.pharmacyShop.findUnique({
    where: { organizationId: org.id, shopKey: key, enabled: true },
    select: { revision: true },
  });
  if (!enabled) return null;
  const entitlements = await resolveOrganizationEntitlements(org.id, tenant);
  if (entitlements.organizationId !== org.id || !shopLicensed({ entitlements })) return null;
  return org;
}
