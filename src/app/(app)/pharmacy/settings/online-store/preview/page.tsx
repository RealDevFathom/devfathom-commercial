import type { Metadata } from 'next';
import Link from 'next/link';
import { ShopCatalogue } from '@/components/pharmacy/store/storefront/shop-catalogue';
import { buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { previewCatalogue, type ShopParams } from '@/lib/pharmacy/store/catalog/read';
import { createTRPCContext } from '@/server/trpc';

export const metadata: Metadata = {
  title: 'Store preview',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};
export default async function PreviewPage({ searchParams }: { searchParams: Promise<ShopParams> }) {
  const catalogue = await previewCatalogue(await createTRPCContext(), await searchParams);
  if (!catalogue)
    return (
      <SectionCard title="Store preview unavailable">
        <p role="status">
          Check your owner access, selected branches and product visibility in store settings.
        </p>
        <Link
          className={buttonVariants({ variant: 'outline', size: 'touch', className: 'mt-4' })}
          href="/pharmacy/settings/online-store"
        >
          Store settings
        </Link>
      </SectionCard>
    );
  const { scopeKey, ...props } = catalogue;
  return <ShopCatalogue key={scopeKey} {...props} />;
}
