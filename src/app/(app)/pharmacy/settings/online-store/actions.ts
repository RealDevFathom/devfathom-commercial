'use server';
import { headers } from 'next/headers';
import { createTRPCContext } from '@/server/trpc';
import { storeAddress } from '@/lib/pharmacy/store/catalog/address';
import {
  findShopMedicines,
  saveShop,
  type ShopChange,
  type ShopSaveResult,
} from '@/lib/pharmacy/store/catalog/settings';
import { TENANT_HOST_HEADER } from '@/lib/tenancy/host';

export async function searchStoreProducts(shopKey: string, term: string, page: number) {
  return findShopMedicines(await createTRPCContext(), shopKey, term, page);
}

export async function updateStore(input: ShopChange): Promise<ShopSaveResult> {
  const ctx = await createTRPCContext();
  if (
    input?.enabled &&
    (!ctx.organization ||
      typeof input.shopKey !== 'string' ||
      !storeAddress(
        ctx.organization.slug,
        input.shopKey,
        (await headers()).get(TENANT_HOST_HEADER)
      ))
  ) {
    return {
      saved: false,
      message:
        'Your hosted store address isn’t ready yet. You can save privately and preview the catalogue.',
    };
  }
  return saveShop(ctx, input);
}
