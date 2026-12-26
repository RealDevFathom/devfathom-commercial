import 'server-only';
import { z } from 'zod';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { activateBranchScope, PharmacyCustomerOrderError } from '../../customer-ordering';
import { listShopPacks } from '../catalog/listings';
import { shopKeyPattern } from '../catalog/address';

export type ShopScope = { organizationId: string; branchId: string };
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const integer = z.number().int().positive().max(2147483647);
export const shopAddress = z
  .object({ shopKey: z.string().regex(shopKeyPattern), branchId: identifier })
  .strict();
const requestedLine = z
  .object({
    packLevelId: identifier,
    quantity: integer.max(99),
    unitsPerPack: integer,
    unitPriceMinor: integer,
  })
  .strict();
const line = requestedLine.extend({
  medicineId: identifier,
  presentationId: identifier,
  productName: z.string(),
  presentation: z.string(),
  packLabel: z.string(),
  prescriptionNeeded: z.boolean(),
});
const uniquePacks = (lines: { packLevelId: string }[]) =>
  new Set(lines.map((i) => i.packLevelId)).size === lines.length;
export const shopLinesSchema = z.array(line).min(1).max(20).refine(uniquePacks);
export type ShopLine = z.infer<typeof line>;
const text = (length: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(length)
    .regex(/^[^\p{Cc}]*$/u);
const checkout = shopAddress.extend({
  clientRequestKey: z.string().uuid(),
  revision: z.number().int().nonnegative().max(2147483647),
  lines: z.array(requestedLine).min(1).max(20).refine(uniquePacks),
});
export const checkoutSchema = z.discriminatedUnion('fulfillment', [
  checkout.extend({ fulfillment: z.literal('COLLECT') }),
  checkout.extend({
    fulfillment: z.literal('DELIVER'),
    addressLine: text(200),
    city: text(80),
    deliveryInstructions: text(300).optional(),
  }),
]);
export type CheckoutInput = z.infer<typeof checkoutSchema>;

// The caller must be in a tenant transaction. Keep the shop and branch stable
// through submission, including when an owner is taking the shop offline.
export async function lockShop(db: ScopedDb, scope: ShopScope, shopKey?: string) {
  await activateBranchScope(db, scope);
  const rows = await db.$queryRaw<
    { shopKey: string; revision: number; hiddenMedicineIds: string[]; hiddenFamilies: string[] }[]
  >`
    SELECT s."shopKey",s.revision,s."hiddenMedicineIds",s."hiddenFamilies"
    FROM pharmacy_shops s JOIN pharmacy_branches b ON b."organizationId"=s."organizationId"
    WHERE s."organizationId"=${scope.organizationId} AND b.id=${scope.branchId}
      AND s.enabled AND b.active AND b.id=ANY(s."branchIds")
    FOR SHARE OF s,b`;
  const shop = rows[0];
  if (!shop || (shopKey !== undefined && shop.shopKey !== shopKey))
    throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
  return shop;
}

export async function quoteShopOrder(
  db: ScopedDb,
  scope: ShopScope,
  input: Pick<CheckoutInput, 'revision' | 'lines'> & { shopKey?: string }
) {
  const shop = await lockShop(db, scope, input.shopKey);
  if (shop.revision !== input.revision) throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
  // Resolve only requested pack IDs. Never trust client medicine IDs, pack
  // relationships, stock, prices or prescription flags.
  const { items } = await listShopPacks(db, scope, {
    page: 1,
    basket: input.lines.map((i) => i.packLevelId),
    hiddenMedicineIds: shop.hiddenMedicineIds,
    hiddenFamilies: shop.hiddenFamilies,
  });
  const byId = new Map(items.map((item) => [item.packLevelId, item]));
  let totalMinor = 0;
  const lines = input.lines.map(
    ({ packLevelId, unitsPerPack, unitPriceMinor, quantity }): ShopLine => {
      const item = byId.get(packLevelId);
      if (!item) throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
      if (item.unitsPerPack !== unitsPerPack || item.unitPriceMinor !== unitPriceMinor)
        throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
      if (quantity > item.availablePacks || quantity * unitsPerPack > 2147483647)
        throw new PharmacyCustomerOrderError('QUOTE_QUANTITY_UNAVAILABLE');
      totalMinor += quantity * item.unitPriceMinor;
      if (totalMinor > 2147483647)
        throw new PharmacyCustomerOrderError('QUOTE_QUANTITY_UNAVAILABLE');
      const {
        medicineId,
        presentationId,
        productName,
        presentation,
        packLabel,
        prescriptionNeeded,
      } = item;
      return {
        medicineId,
        presentationId,
        packLevelId,
        quantity,
        unitsPerPack,
        unitPriceMinor,
        productName,
        presentation,
        packLabel,
        prescriptionNeeded,
      };
    }
  );
  return { lines, totalMinor, prescriptionNeeded: lines.some((item) => item.prescriptionNeeded) };
}

export async function recheckShopOrder(
  db: ScopedDb,
  scope: ShopScope,
  order: { revision: number; lines: unknown; totalMinor?: number; prescriptionNeeded?: boolean }
): Promise<ShopLine[]> {
  const saved = shopLinesSchema.parse(order.lines);
  const current = await quoteShopOrder(db, scope, { revision: order.revision, lines: saved });
  if (
    (order.totalMinor !== undefined && order.totalMinor !== current.totalMinor) ||
    (order.prescriptionNeeded !== undefined &&
      order.prescriptionNeeded !== current.prescriptionNeeded) ||
    current.lines.some(
      (item, i) =>
        item.prescriptionNeeded !== saved[i]!.prescriptionNeeded ||
        item.medicineId !== saved[i]!.medicineId ||
        item.presentationId !== saved[i]!.presentationId ||
        item.productName !== saved[i]!.productName ||
        item.presentation !== saved[i]!.presentation ||
        item.packLabel !== saved[i]!.packLabel
    )
  )
    throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
  return current.lines;
}
