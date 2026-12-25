import 'server-only';
import { z } from 'zod';
import { hasModule } from '@/lib/entitlements';
import { isBranchOwner } from '@/lib/pharmacy/branch-admission';
import { evaluateSessionUser, temporaryPasswordBlocks } from '@/lib/auth/session-state';
import { isTenantLifecycleAccessible } from '@/lib/tenancy/host';
import { isSupportSessionActor } from '@/lib/tenancy/support-session-rule';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

export const families = [
  { value: 'PHARMACEUTICAL', label: 'Medicines' },
  { value: 'BIOLOGICAL', label: 'Biological products' },
  { value: 'DEVICE', label: 'Medical devices' },
  { value: 'ALTERNATIVE', label: 'Alternative medicines' },
  { value: 'FRONT_SHOP', label: 'Front shop' },
];

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const changes = z
  .object({
    shopKey: z.string().uuid(),
    revision: z.number().int().nonnegative().max(2147483646),
    shopName: z
      .string()
      .trim()
      .max(90)
      .regex(/^[^\p{Cc}]*$/u),
    branchIds: z.array(id).max(500),
    hiddenMedicineIds: z.array(id).max(1000),
    hiddenFamilies: z
      .array(z.string().refine((value) => families.some((f) => f.value === value)))
      .max(families.length),
    enabled: z.boolean(),
    confirmPublish: z.boolean(),
  })
  .strict();
// Taking the store offline must work even when the draft is invalid or a
// previously published branch has since been deactivated.
const offline = changes.pick({ shopKey: true, revision: true }).extend({
  enabled: z.literal(false),
  takeOffline: z.literal(true),
});
const updates = z.union([offline, changes]);
export type ShopChange = z.infer<typeof updates>;

export function shopLicensed(ctx: Pick<TRPCContext, 'entitlements'>) {
  return (
    ctx.entitlements.vertical === 'PHARMACY' &&
    hasModule(ctx.entitlements, 'pharmacy-core') &&
    hasModule(ctx.entitlements, 'pharmacy-counter')
  );
}

export async function asShopOwner<T>(
  ctx: TRPCContext,
  read: (db: ScopedDb, organizationId: string, actorId: string) => Promise<T>
): Promise<T | null> {
  const user = ctx.session?.user;
  const org = ctx.organization;
  if (
    !org ||
    !user?.id ||
    !evaluateSessionUser(user).ok ||
    temporaryPasswordBlocks(user, 'pharmacy.shop') ||
    user.organizationId !== org.id ||
    ctx.entitlements.organizationId !== org.id ||
    !shopLicensed(ctx) ||
    org.vertical !== 'PHARMACY' ||
    !isTenantLifecycleAccessible(org.status) ||
    isSupportSessionActor(ctx)
  )
    return null;
  return ctx.db.$transaction(async (tx) => {
    const db = tx as ScopedDb;
    if (!(await isBranchOwner(db, { organizationId: org.id, actorId: user.id }))) return null;
    return read(db, org.id, user.id);
  });
}

const branchSelect = { id: true, name: true } as const;
const medicineSelect = {
  id: true,
  productName: true,
  brandName: true,
  manufacturer: true,
} as const;
export async function ownerSettings(ctx: TRPCContext) {
  return asShopOwner(ctx, async (db, organizationId) => {
    const shop = await db.pharmacyShop.findUnique({ where: { organizationId } });
    if (!shop) return null;
    const branches = await db.pharmacyBranch.findMany({
      where: { organizationId, active: true },
      select: branchSelect,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const hidden = await db.medicine.findMany({
      where: { organizationId, id: { in: shop.hiddenMedicineIds } },
      select: medicineSelect,
      orderBy: [{ productName: 'asc' }, { id: 'asc' }],
    });
    const branchIds =
      shop.revision === 0 && !shop.enabled && branches.length === 1
        ? [branches[0]!.id]
        : branches.filter((b) => shop.branchIds.includes(b.id)).map((b) => b.id);
    return {
      shopKey: shop.shopKey,
      revision: shop.revision,
      enabled: shop.enabled,
      shopName: shop.shopName ?? '',
      branchIds,
      hiddenFamilies: shop.hiddenFamilies,
      branches,
      hidden,
    };
  });
}
export type ShopSettings = NonNullable<Awaited<ReturnType<typeof ownerSettings>>>;

export async function findShopMedicines(
  ctx: TRPCContext,
  shopKey: string,
  query: string,
  page = 1
) {
  if (
    typeof query !== 'string' ||
    query.trim().length < 2 ||
    query.length > 80 ||
    /\p{Cc}/u.test(query) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 10000 ||
    typeof shopKey !== 'string'
  )
    return null;
  const term = query.trim().replace(/[\\_%]/g, '\\$&');
  return asShopOwner(ctx, async (db, organizationId) => {
    const match = await db.pharmacyShop.findUnique({
      where: { organizationId, shopKey },
      select: { revision: true },
    });
    if (!match) return null;
    return db.medicine.findMany({
      where: {
        organizationId,
        saleable: true,
        OR: [
          { productName: { contains: term, mode: 'insensitive' } },
          { brandName: { contains: term, mode: 'insensitive' } },
        ],
      },
      select: medicineSelect,
      orderBy: [{ productName: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * 12,
      take: 13,
    });
  });
}

export type ShopSaveResult = { saved: true; revision: number } | { saved: false; message: string };
export async function saveShop(ctx: TRPCContext, input: ShopChange): Promise<ShopSaveResult> {
  const invalid = {
    saved: false,
    message: 'Check the store name, branches and hidden products, then try again.',
  } as const;
  const stale = {
    saved: false,
    message: 'These settings have changed. Reload the page before saving again.',
  } as const;
  const parsed = updates.safeParse(input);
  if (!parsed.success || ctx.organization?.isDemo) return invalid;
  const { shopKey, revision, enabled } = parsed.data;
  const draft = 'takeOffline' in parsed.data ? null : parsed.data;
  const branchIds = [...new Set(draft?.branchIds)];
  const hiddenMedicineIds = [...new Set(draft?.hiddenMedicineIds)];
  const hiddenFamilies = [...new Set(draft?.hiddenFamilies)];
  if (enabled && !branchIds.length)
    return { saved: false, message: 'Choose at least one active branch before publishing.' };
  if (enabled && ctx.organization?.status === 'ONBOARDING')
    return { saved: false, message: 'Finish pharmacy setup before publishing.' };
  return (
    (await asShopOwner<ShopSaveResult>(ctx, async (db, organizationId, actorId) => {
      const shop = await db.pharmacyShop.findUnique({
        where: { organizationId, shopKey },
        select: { revision: true, enabled: true },
      });
      if (!shop || shop.revision !== revision || (!draft && !shop.enabled)) return stale;
      if (enabled && !shop.enabled && !draft?.confirmPublish)
        return {
          saved: false,
          message: 'Confirm that the selected branches may show prices and stock publicly.',
        };
      if (
        branchIds.length &&
        (await db.pharmacyBranch.count({
          where: { organizationId, active: true, id: { in: branchIds } },
        })) !== branchIds.length
      )
        return invalid;
      if (
        hiddenMedicineIds.length &&
        (await db.medicine.count({ where: { organizationId, id: { in: hiddenMedicineIds } } })) !==
          hiddenMedicineIds.length
      )
        return invalid;
      // Compare-and-swap also binds an old tab to its original shop on a workspace switch.
      const result = await db.pharmacyShop.updateMany({
        where: { organizationId, shopKey, revision, ...(!draft && { enabled: true }) },
        data: {
          enabled,
          ...(draft && {
            shopName: draft.shopName || null,
            branchIds,
            hiddenMedicineIds,
            hiddenFamilies,
          }),
          revision: { increment: 1 },
        },
      });
      if (result.count !== 1) return stale;
      await db.auditLog.create({
        data: {
          organizationId,
          actorId,
          category: 'PHARMACY',
          operation: 'UPDATE',
          source: 'SYSTEM',
          outcome: 'SUCCESS',
          action: 'pharmacy.shop.settings',
          targetType: 'PharmacyShop',
          targetId: shopKey,
          metadata: {
            wasEnabled: shop.enabled,
            enabled,
            revision: revision + 1,
            ...(draft && {
              branchIds,
              hiddenFamilies,
              hiddenProductCount: hiddenMedicineIds.length,
            }),
          },
        },
      });
      return { saved: true, revision: revision + 1 };
    })) ?? { saved: false, message: 'Only the pharmacy owner can change this store.' }
  );
}
