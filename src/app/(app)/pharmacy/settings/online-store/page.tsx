import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { NoAccessCard } from '@/components/pharmacy/no-access-card';
import { StoreSettings } from '@/components/pharmacy/store/owner/store-settings';
import { PageHeader } from '@/components/ui/page-header';
import { storeAddress } from '@/lib/pharmacy/store/catalog/address';
import { families, ownerSettings } from '@/lib/pharmacy/store/catalog/settings';
import { portalWhatsAppReady } from '@/lib/pharmacy/portal-delivery';
import { readWhatsAppConfig } from '@/lib/pharmacy/whatsapp/provider';
import { getStorageAvailability } from '@/lib/storage';
import { TENANT_HOST_HEADER } from '@/lib/tenancy/host';
import { createTRPCContext } from '@/server/trpc';
import { searchStoreProducts, updateStore } from './actions';

export const metadata: Metadata = {
  title: 'Online store',
  robots: { index: false, follow: false },
};
export default async function StoreSettingsPage() {
  const ctx = await createTRPCContext();
  const initial = await ownerSettings(ctx);
  const org = ctx.organization;
  if (!initial || !org)
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="Pharmacy settings" heading="Online store" />
        <NoAccessCard what="store settings" whoToAsk="the pharmacy owner" />
      </div>
    );
  const whatsapp = readWhatsAppConfig();
  const address = storeAddress(
    org.slug,
    initial.shopKey,
    (await headers()).get(TENANT_HOST_HEADER)
  );
  return (
    <StoreSettings
      key={initial.shopKey + ':' + initial.revision}
      initial={initial}
      phoneReady={whatsapp.provider === 'meta' && portalWhatsAppReady(org.id, whatsapp)}
      uploadsReady={getStorageAvailability().available}
      families={families}
      pharmacyName={org.displayName}
      address={address}
      demo={org.isDemo}
      onboarding={org.status === 'ONBOARDING'}
      searchAction={searchStoreProducts}
      saveAction={updateStore}
    />
  );
}
